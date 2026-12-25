// V06 (review of 1.15.0, H15): two DSH processes on the same data (the desktop app and `dsh web`) do not both drive a
// chain. V06a: one claim file per chain; the other process only reads the chain, and takes it over once the holder
// exits or crashes.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { createHost } from '../host.mjs'
import { tmpdir } from '../tmp.mjs'
import * as plugin from '../../index.js'
import { RelayEngine } from '../../lib/engine.js'
import { CLAIM_WATCH, ChainClaims } from '../../lib/owner.js'
import { startFeishuWatch } from '../../lib/feishu-service.js'

const CONFIG = { pluginVerify: false, independentReview: false, requireHumanFinish: false, requireAcceptance: false }
const workspace = () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-v06-ws-'))
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}
const claimFile = (home, chainId) => join(home, 'longtask-relay', 'owners', `${chainId}.json`)

/** Host A with a chain started by its session s1. */
async function firstHost(config = CONFIG) {
  const host = createHost({ plugin, config })
  const drive = host.open({ id: 's1', cwd: workspace() })
  host.say('s1', 'start a chain')
  drive.step()
  const started = await host.callTool('s1', 'relay_start', { objective: 'ship the thing' })
  assert.equal(started.ok, true, JSON.stringify(started))
  return { host, chainId: started.chainId, drive }
}

/** A second host process on the same DSH home and session data. */
const secondHost = (first, config = CONFIG) => createHost({ plugin, config, home: first.home, store: first.stored })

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

// V06b: the files every DSH process on the home writes (the chain index, the fingerprints, the relay locks) change only
// under the host's cross-process file lock, read again under it.
const lib = name => pathToFileURL(join(import.meta.dirname, '..', '..', 'lib', name)).href

/** A child process running `code` (an ES module) with `args`; resolves with its stdout once it exits 0. */
function runChild(code, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    child.on('exit', code => (code === 0 ? resolve(out) : reject(new Error(`child exited ${code}: ${err}`))))
  })
}

const WRITER = `
import { ChainIndex } from '${lib('chain-store.js')}'
import { ChainFingerprints } from '${lib('fingerprints.js')}'
import { sharedFilesSettled } from '${lib('shared-file.js')}'
const [home, tag, startAt] = process.argv.slice(1)
const index = new ChainIndex(home)
const prints = new ChainFingerprints(home)
while (Date.now() < Number(startAt)) await new Promise(resolve => setTimeout(resolve, 5))
for (let i = 0; i < 40; i += 1) {
  index.remember({ chainId: 'chain-' + tag + '-' + i, truthDir: home + '/' + tag + '/' + i, cwd: home, title: tag + i })
  prints.set('chain-' + tag + '-' + i, [{ id: 'F001', title: tag + ' ' + i }])
  await sharedFilesSettled()
}
`

test('H15: two processes each writing 40 times lose no index entry and no fingerprint, and no list looks tampered', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-v06-shared-'))
  const startAt = String(Date.now() + 1500)
  await Promise.all(['a', 'b'].map(tag => runChild(WRITER, [home, tag, startAt])))
  const ids = ['a', 'b'].flatMap(tag => Array.from({ length: 40 }, (_, i) => `chain-${tag}-${i}`))
  const index = JSON.parse(readFileSync(join(home, 'index.json'), 'utf8'))
  assert.deepEqual(index.chains.map(entry => entry.chainId).sort(), [...ids].sort(), 'every index entry of both processes is there')
  const prints = JSON.parse(readFileSync(join(home, 'fingerprints.json'), 'utf8'))
  assert.deepEqual(Object.keys(prints.chains).sort(), [...ids].sort(), 'every fingerprint of both processes is there')
  // The tamper check compares a chain's list with its fingerprint: each one is still what its writer froze.
  for (const id of ids) {
    const [, tag, i] = id.split('-')
    assert.deepEqual(prints.chains[id].features, [{ id: 'F001', title: `${tag} ${i}` }], id)
  }
  assert.equal(existsSync(join(home, 'index.json.lock')) || existsSync(join(home, 'fingerprints.json.lock')), false, 'the writer locks are given back')
})

test('H15: a write in this process is read back at once, before its commit under the lock', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-v06-overlay-'))
  const { ChainIndex } = await import(lib('chain-store.js'))
  const { ChainFingerprints } = await import(lib('fingerprints.js'))
  const { sharedFilesSettled } = await import(lib('shared-file.js'))
  const index = new ChainIndex(home)
  index.remember({ chainId: 'chain-x', truthDir: join(home, 'x'), cwd: home })
  // Another object on the same file in this process sees it too.
  assert.equal(new ChainIndex(home).locate('chain-x'), join(home, 'x'))
  new ChainFingerprints(home).set('chain-x', [{ id: 'F001', title: 'one' }])
  assert.deepEqual(new ChainFingerprints(home).get('chain-x').features, [{ id: 'F001', title: 'one' }])
  new ChainFingerprints(home).remove('chain-x')
  assert.equal(new ChainFingerprints(home).get('chain-x'), undefined)
  index.forget('chain-x')
  assert.equal(index.locate('chain-x'), undefined)
  await sharedFilesSettled()
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'index.json'), 'utf8')).chains, [])
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'fingerprints.json'), 'utf8')).chains, {})
})

const LOCKER = `
import { createInterface } from 'node:readline'
import { LOCK_WATCH, RelayLocks } from '${lib('locks.js')}'
import { ChainClaims, holderLive } from '${lib('owner.js')}'
const [path, owners, session] = process.argv.slice(1)
LOCK_WATCH.ms = 100
const claims = new ChainClaims(owners)
const say = value => process.stdout.write(JSON.stringify(value) + '\\n')
const locks = new RelayLocks({
  path,
  owner: () => ({ pid: process.pid, instance: claims.instance }),
  ownerLive: holderLive,
  alive: id => id === session,
  grant: (id, lock) => say({ granted: id, holder: lock.holder }),
})
const request = { sessionId: session, chainId: 'chain-v06', name: 'heavy', scope: 'machine' }
for await (const line of createInterface({ input: process.stdin })) {
  if (line === 'acquire') say({ acquire: await locks.acquire(request) })
  if (line === 'release') say({ release: await locks.release(request) })
  if (line === 'status') say({ status: locks.status('chain-v06') })
  if (line === 'wait') say({ wait: locks.waitOf(session)?.name ?? null })
  if (line.startsWith('race ')) {
    const [, at, name] = line.split(' ')
    while (Date.now() < Number(at)) {}
    say({ race: await locks.acquire({ ...request, name }) })
  }
  if (line === 'exit') process.exit(0)
}
`

/** A relayd of its own process holding relay locks for one session; send a command, wait for its answer line. */
function locker(path, owners, session) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', LOCKER, path, owners, session], { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = []
  let buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    const parts = buffer.split('\n')
    buffer = parts.pop()
    lines.push(...parts.filter(Boolean).map(part => JSON.parse(part)))
  })
  const next = async (key, ms = 5000) => {
    const deadline = Date.now() + ms
    for (;;) {
      const at = lines.findIndex(line => key in line)
      if (at >= 0) return lines.splice(at, 1)[0][key]
      if (Date.now() > deadline) return undefined
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  return {
    child,
    next,
    send: async (command) => {
      child.stdin.write(`${command}\n`)
      return next(command.split(' ')[0])
    },
  }
}

test('H15: relay_lock machine locks are one lock across DSH processes; the queue and a gone holder pass it on', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'relay-v06-locks-'))
  const path = join(home, 'locks.json')
  const owners = join(home, 'owners')
  const a = locker(path, owners, 'session-a')
  const b = locker(path, owners, 'session-b')
  t.after(() => { for (const one of [a, b]) try { one.child.kill() } catch { /* gone */ } })

  assert.equal((await a.send('acquire')).held, true)
  const queued = await b.send('acquire')
  assert.equal(queued.held, false, `the second process took a held lock: ${JSON.stringify(queued)}`)
  assert.equal(queued.holder, 'session-a')
  assert.equal(queued.position, 1)
  assert.equal((await b.send('status'))[0].holder, 'session-a', 'the holder of the other process is not judged gone')

  assert.equal((await a.send('release')).released, true)
  assert.equal(await b.next('granted'), 'session-b', 'the waiter of the other process is told it is theirs')
  assert.equal((await a.send('status'))[0].holder, 'session-b')

  // Its holder's process dies: the lock passes on to the waiter of the other process.
  assert.equal((await a.send('acquire')).position, 1)
  b.child.kill('SIGKILL')
  assert.equal(await a.next('granted'), 'session-a', 'a holder whose process is gone passes the lock on')
  assert.equal((await a.send('status'))[0].holder, 'session-a')
  a.child.stdin.write('exit\n')
})

test('H15: two DSH processes asking for the same machine lock at the same moment: exactly one holds it, 40 times over', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'relay-v06-race-'))
  const path = join(home, 'locks.json')
  const owners = join(home, 'owners')
  const a = locker(path, owners, 'session-a')
  const b = locker(path, owners, 'session-b')
  t.after(() => { for (const one of [a, b]) try { one.child.kill() } catch { /* gone */ } })
  assert.equal((await a.send('status')).length, 0, 'both processes are up')
  assert.equal((await b.send('status')).length, 0)
  for (let round = 0; round < 40; round += 1) {
    const line = `race ${Date.now() + 60} heavy-${round}`
    const [first, second] = await Promise.all([a.send(line), b.send(line)])
    assert.equal([first, second].filter(outcome => outcome?.held === true).length, 1, `round ${round}: ${JSON.stringify([first, second])}`)
  }
  for (const one of [a, b]) one.child.stdin.write('exit\n')
})

test('H15: a lease that runs out in one relayd passes the lock to the waiter of another, which reads the file before it acquires', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'relay-v06-lease-'))
  const { RelayLocks } = await import(lib('locks.js'))
  const { holderLive } = await import(lib('owner.js'))
  const path = join(home, 'locks.json')
  let clock = Date.parse('2026-12-24T10:00:00Z')
  const told = []
  const relayd = (session) => {
    const claims = new ChainClaims(join(home, 'owners'))
    const locks = new RelayLocks({ path, now: () => clock, owner: () => ({ pid: process.pid, instance: claims.instance }), ownerLive: holderLive, alive: id => id === session, grant: id => told.push(id) })
    t.after(() => { locks.dispose(); claims.releaseAll() })
    return locks
  }
  const a = relayd('session-a')
  const b = relayd('session-b')
  const request = session => ({ sessionId: session, chainId: 'chain-v06', name: 'heavy', scope: 'machine', leaseMinutes: 1 })
  assert.equal((await a.acquire(request('session-a'))).held, true)
  // b's map is empty until it reads the file again: it must not give itself the lock.
  const waiting = await b.acquire(request('session-b'))
  assert.equal(waiting.held, false)
  assert.equal(waiting.position, 1)
  clock += 61_000
  assert.equal(b.status('chain-v06')[0].holder, null, 'a lease that ran out shows as passed on')
  await b.queue
  assert.deepEqual(told, ['session-b'])
  assert.equal(a.status('chain-v06')[0].holder, 'session-b')
  assert.equal((await b.release(request('session-b'))).released, true)
  assert.deepEqual(a.status('chain-v06'), [])
})

test('claude-longtask-relay #127 9: a session whose DSH restarted while it stood in line does not count as waiting until it asks again, and gets its turn then', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'relay-v06-line-'))
  const [path, owners] = [join(home, 'locks.json'), join(home, 'owners')]
  const open = (session) => { const it = locker(path, owners, session); t.after(() => { try { it.child.kill() } catch { /* gone */ } }); return it }
  const holder = open('session-a')
  assert.equal((await holder.send('acquire')).held, true)
  const before = open('session-b')
  assert.equal((await before.send('acquire')).held, false)
  assert.equal(await before.send('wait'), 'heavy')
  before.child.kill()
  await new Promise(resolve => before.child.once('close', resolve))
  const after = open('session-b')
  assert.equal(await after.send('wait'), null, 'its turn would pass by: it must not be left standing')
  assert.deepEqual([(await after.send('acquire')).position, await after.send('wait')], [1, 'heavy'])
  await holder.send('release')
  assert.equal(await after.next('granted'), 'session-b')
})

test('H15: a relayd that reloads in the same process keeps the locks its live sessions hold, and tells their waiters', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'relay-v06-reload-'))
  const { RelayLocks } = await import(lib('locks.js'))
  const { holderLive } = await import(lib('owner.js'))
  const path = join(home, 'locks.json')
  const told = []
  const relayd = () => {
    const claims = new ChainClaims(join(home, 'owners'))
    const locks = new RelayLocks({ path, owner: () => ({ pid: process.pid, instance: claims.instance }), ownerLive: holderLive, alive: id => id.startsWith('session-'), grant: id => told.push(id) })
    return { claims, locks }
  }
  const request = session => ({ sessionId: session, chainId: 'chain-v06', name: 'heavy', scope: 'machine' })
  const before = relayd()
  assert.equal((await before.locks.acquire(request('session-a'))).held, true)
  assert.equal((await before.locks.acquire(request('session-b'))).position, 1)
  // The plugin reloads (an upgrade, a saved setting): the relayd is new, the sessions live on in the host.
  before.locks.dispose()
  before.claims.releaseAll()
  const after = relayd()
  t.after(() => { after.locks.dispose(); after.claims.releaseAll() })
  assert.equal(after.locks.status('chain-v06')[0].holder, 'session-a', 'the lock of a live session is not passed on')
  await after.locks.queue
  assert.equal((await after.locks.release(request('session-a'))).released, true)
  assert.deepEqual(told, ['session-b'], 'the waiter recorded before the reload is told')
})

// V06c: a waiting item's notice and Feishu card go out once, and a press is handled by the DSH that drives the chain.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (what, ms) => {
  const deadline = Date.now() + ms
  while (!what()) {
    if (Date.now() > deadline) return false
    await sleep(50)
  }
  return true
}
/** The relayd instance holding the host's duty claim (not a chain's) whose name starts with prefix. */
const dutyHolder = (home, prefix) => {
  const dir = join(home, 'longtask-relay', 'owners')
  const name = readdirSync(dir).find(entry => entry.startsWith(prefix) && entry.endsWith('.json'))
  return name === undefined ? undefined : JSON.parse(readFileSync(join(dir, name), 'utf8')).instance
}

test('H15 (V06c): two DSH processes on the same data send a waiting item\'s notice once, and the one left does not send it again', async (t) => {
  const posts = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => { posts.push(body); response.end('{}') })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const config = { ...CONFIG, notifyWebhook: `http://127.0.0.1:${server.address().port}/hook` }
  const first = await firstHost(config)
  const second = secondHost(first.host, config)
  t.after(() => { first.host.dispose(); second.dispose() })
  const paused = await first.host.callTool('s1', 'relay_control', { action: 'pause', reason: '等需求方部署' })
  assert.equal(paused.ok, true, JSON.stringify(paused))
  const told = () => posts.filter(body => body.includes('等需求方部署')).length
  assert.ok(await waitFor(() => told() > 0, 8000), 'nobody told the waiting item')
  await sleep(3000) // the other DSH's scan runs too
  assert.equal(told(), 1, 'the item was told by both DSH processes')

  // The DSH that told it goes away; the one left takes the duty over from what it left, and tells nothing again.
  const holder = dutyHolder(first.host.home, 'notify-')
  const [gone, left] = holder === first.host.engine.claims.instance ? [first.host, second] : [second, first.host]
  gone.dispose()
  left.engine.onNotice?.()
  assert.ok(await waitFor(() => dutyHolder(first.host.home, 'notify-') === left.engine.claims.instance, 8000), 'the DSH left did not take the duty over')
  await sleep(1500)
  assert.equal(told(), 1, 'the DSH that took over told the item again')
})

function fakeFeishu() {
  const sdk = { cards: [], patches: [], triggers: [], started: 0 }
  sdk.Client = class {
    constructor() {
      this.im = {
        message: {
          create: async ({ data }) => {
            sdk.cards.push(JSON.parse(data.content))
            return { data: { message_id: `om_${sdk.cards.length}` } }
          },
          patch: async ({ path, data }) => {
            sdk.patches.push({ messageId: path.message_id, card: JSON.parse(data.content) })
            return { data: {} }
          },
        },
        chat: { list: async () => ({ data: { items: [{ chat_id: 'oc_test', name: 'relay' }] } }) },
      }
    }
  }
  sdk.EventDispatcher = class {
    register(handlers) {
      sdk.triggers.push(handlers['card.action.trigger'])
      return this
    }
  }
  sdk.WSClient = class {
    start() { sdk.started += 1; return Promise.resolve() }
    close() {}
    getConnectionStatus() { return { state: 'connected' } }
  }
  return sdk
}
const buttonsOf = (card) => {
  const found = []
  const walk = (node) => {
    if (Array.isArray(node)) node.forEach(walk)
    else if (node !== null && typeof node === 'object') {
      if (node.tag === 'button') found.push(node)
      Object.values(node).forEach(walk)
    }
  }
  walk(card)
  return found
}
/** Press a button over the last connection opened (with one connection, the only one). */
const press = (sdk, at, button) => sdk.triggers.at(-1)({ operator: { open_id: 'ou_owner' }, context: { open_message_id: `om_${at + 1}` }, action: { value: button.behaviors[0].value, form_value: {} } })

test('H15 (V06c): one Feishu connection and one card for two DSH processes; a press and an approval on a chain the other DSH drives are handled by that DSH', async (t) => {
  const sdk = fakeFeishu()
  const config = { ...CONFIG, feishuEnabled: true, feishuAppId: 'cli_test', feishuAppSecret: 'secret_test', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' }
  const first = await firstHost(config)
  const second = secondHost(first.host, config)
  const home = join(first.host.home, 'longtask-relay')
  // The DSH that does not drive the chain starts its sidecar first, so it is the one on the Feishu connection.
  const there = startFeishuWatch({}, second.engine, second.remote, home, { loadSdk: async () => sdk })
  const here = startFeishuWatch({}, first.host.engine, first.host.remote, home, { loadSdk: async () => sdk })
  t.after(() => { here.dispose(); there.dispose(); first.host.dispose(); second.dispose() })
  await there.sync()
  await here.sync()
  assert.equal(sdk.started, 1, 'both DSH processes opened a Feishu connection: a press would reach either')

  const paused = await first.host.callTool('s1', 'relay_control', { action: 'pause', reason: '等需求方部署' })
  assert.equal(paused.ok, true, JSON.stringify(paused))
  const resumeCards = () => sdk.cards.map((card, at) => ({ card, at })).filter(({ card }) => JSON.stringify(card).includes('等需求方部署'))
  assert.ok(await waitFor(() => resumeCards().length > 0, 8000), 'no card for the paused chain')
  await sleep(2500)
  assert.equal(resumeCards().length, 1, 'the card went out twice')

  const { card, at } = resumeCards()[0]
  const button = buttonsOf(card).find(entry => entry.behaviors?.[0]?.value?.act !== 'refresh')
  const answer = await press(sdk, at, button)
  assert.equal(answer.toast.type, 'success', JSON.stringify(answer))
  assert.notEqual(first.host.engine.findChain(first.chainId).chain.status, 'paused', 'the press did not resume the chain')

  // A session of the DSH that drives the chain asks for an approval: the card goes out from the DSH on the connection,
  // and the press answers the session where it runs.
  const asked = here.authorize({ agent: first.drive.agent, toolName: 'bash', callId: 'call-9', reason: 'run a check' })
  const approvalCard = () => sdk.cards.findIndex(entry => buttonsOf(entry).some(one => one.text?.content === '允许本次'))
  assert.ok(await waitFor(() => approvalCard() >= 0, 8000), 'no approval card')
  const allow = buttonsOf(sdk.cards[approvalCard()]).find(one => one.text?.content === '允许本次')
  const allowed = await press(sdk, approvalCard(), allow)
  assert.equal(allowed.toast.type, 'success', JSON.stringify(allowed))
  assert.equal(await asked, 'allowed-once')
  const { store } = first.host.engine.findChain(first.chainId)
  assert.ok(store.readAudit(first.chainId, 1000).some(record => record.kind === 'approval.remote' && record.detail?.by === 'feishu:ou_owner'), 'the grant is not in the chain audit')
})

test('H15 P35: a DSH with Feishu off does not hold the Feishu duty; the DSH started later with Feishu set takes it and connects', async (t) => {
  const sdk = fakeFeishu()
  const first = await firstHost()
  const second = secondHost(first.host)
  const home = join(first.host.home, 'longtask-relay')
  const set = engine => Object.assign(Object.create(engine), { config: { ...engine.config, feishuEnabled: true, feishuAppId: 'cli_test', feishuAppSecret: 'secret_test', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' } })
  // Started first, Feishu not set there.
  const off = startFeishuWatch({}, first.host.engine, first.host.remote, home, { loadSdk: async () => sdk })
  const configured = set(second.engine)
  const on = startFeishuWatch({}, configured, second.remote, home, { loadSdk: async () => sdk })
  t.after(() => { on.dispose(); off.dispose(); first.host.dispose(); second.dispose() })
  await on.sync()
  assert.equal(dutyHolder(first.host.home, 'feishu-'), second.engine.claims.instance, 'the DSH with Feishu set does not hold the duty')
  assert.equal(sdk.started, 1, 'the DSH with Feishu set did not connect')
  // Feishu turned off there: the next tick gives the duty up.
  configured.config = { ...configured.config, feishuEnabled: false }
  assert.ok(await waitFor(() => dutyHolder(first.host.home, 'feishu-') !== second.engine.claims.instance, 5000), 'the DSH with Feishu turned off still holds the duty')
})

test('H15 P36: a DSH whose claim another DSH took over writes nothing more to that chain; the DSH that took it writes as before', async (t) => {
  const first = await firstHost()
  t.after(() => first.host.dispose())
  const second = secondHost(first.host)
  t.after(() => second.dispose())
  const { chainId } = first
  // The first DSH was suspended long enough to be taken for gone: the second took the chain over, then the first resumed.
  rmSync(claimFile(first.host.home, chainId))
  assert.equal(second.engine.claims.claim(chainId), true)
  assert.equal(first.host.engine.claims.holds(chainId), false)

  const elsewhere = (error) => {
    assert.equal(error.code, 'chain_elsewhere', String(error))
    assert.match(error.message, /driven by another DSH on this computer \(pid \d+\)/)
    return true
  }
  const stale = first.host.engine
  const { store } = stale.findChain(chainId)
  assert.throws(() => store.update(chainId, (record) => { record.objective = 'written by the stale DSH' }), elsewhere, 'chain store')
  assert.throws(() => store.appendAudit(chainId, { kind: 'stale.write', actor: 'host' }), elsewhere, 'audit')
  assert.throws(() => stale.seals.update(chainId, (entry) => { entry.trustedCommands = { 'stale': true } }), elsewhere, 'seal')
  assert.throws(() => stale.fingerprints.set(chainId, [{ id: 'F-stale', title: 'stale' }]), elsewhere, 'fingerprint')
  await assert.rejects(stale.groupCandidate(chainId, 'G1'), elsewhere, 'delivery')

  // Nothing the stale DSH tried landed; the DSH that took the chain over writes as before.
  const fresh = second.engine
  const taken = fresh.findChain(chainId).store
  assert.notEqual(taken.readChain(chainId).objective, 'written by the stale DSH')
  assert.equal(fresh.seals.get(chainId)?.trustedCommands?.stale, undefined)
  assert.equal(fresh.fingerprints.get(chainId), undefined)
  taken.update(chainId, (record) => { record.objective = 'written by the holder' })
  taken.appendAudit(chainId, { kind: 'holder.write', actor: 'host' })
  fresh.seals.update(chainId, (entry) => { entry.trustedCommands = { holder: true } })
  fresh.fingerprints.set(chainId, [{ id: 'F1', title: 'one' }])
  assert.equal(taken.readChain(chainId).objective, 'written by the holder')
  assert.equal(fresh.seals.get(chainId).trustedCommands.holder, true)
  assert.deepEqual(fresh.fingerprints.get(chainId).features, [{ id: 'F1', title: 'one' }])
  await assert.rejects(fresh.groupCandidate(chainId, 'G1'), (error) => error.code !== 'chain_elsewhere', 'the holder reaches the delivery itself')
})

test('P62: a fingerprint file that cannot be read (not missing) is not taken as empty; the next set keeps the other chains', async () => {
  const { mkdirSync } = await import('node:fs')
  const { ChainFingerprints } = await import(lib('fingerprints.js'))
  const { sharedFilesSettled } = await import(lib('shared-file.js'))
  // A directory where the file should be: readFileSync fails with EISDIR, as it would with EBUSY or EPERM.
  const home = mkdtempSync(join(tmpdir(), 'relay-v06-p62-'))
  mkdirSync(join(home, 'fingerprints.json'))
  writeFileSync(join(home, 'fingerprints.json.bak'), JSON.stringify({ version: 1, chains: { 'chain-a': { features: [{ id: 'F1', title: 'one' }], frozenAt: 'x' } } }))
  const prints = new ChainFingerprints(home)
  assert.deepEqual(prints.get('chain-a')?.features, [{ id: 'F1', title: 'one' }], 'the last good copy is read, not an empty list')
  prints.set('chain-b', [{ id: 'F9', title: 'nine' }])
  assert.deepEqual(Object.keys(prints.read().chains).sort(), ['chain-a', 'chain-b'], 'the set keeps the other chain')
  // No good copy either: the read fails instead of answering "no list frozen".
  const bare = mkdtempSync(join(tmpdir(), 'relay-v06-p62-'))
  mkdirSync(join(bare, 'fingerprints.json'))
  assert.throws(() => new ChainFingerprints(bare).get('chain-a'), /EISDIR|EPERM|illegal operation/i)
  // Missing: an empty list, as before.
  const fresh = mkdtempSync(join(tmpdir(), 'relay-v06-p62-'))
  assert.equal(new ChainFingerprints(fresh).get('chain-a'), undefined)
  new ChainFingerprints(fresh).set('chain-a', [{ id: 'F1', title: 'one' }])
  await sharedFilesSettled()
  assert.deepEqual(JSON.parse(readFileSync(join(fresh, 'fingerprints.json'), 'utf8')).chains['chain-a'].features, [{ id: 'F1', title: 'one' }])
})
