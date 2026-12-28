// F13: atomic claim takeover, scheduled claim-write failures, corrupt lock files, lease renewal, shared AloneCommands and async macOS memory sampling.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { tmpdir } from '../tmp.mjs'
import { CLAIM_LOCK, ChainClaims } from '../../lib/owner.js'
import { RelayLocks } from '../../lib/locks.js'
import { AloneCommands, MachineGate, freeMemorySampler } from '../../lib/machine.js'
import { sharedFilesSettled } from '../../lib/shared-file.js'
import { startNotificationWatch } from '../../lib/notify-watch.js'
import { startFeishuWatch } from '../../lib/feishu-service.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (condition, ms = 2500) => {
  const deadline = Date.now() + ms
  while (!condition() && Date.now() < deadline) await sleep(10)
  return condition()
}
const libUrl = name => pathToFileURL(join(import.meta.dirname, '..', '..', 'lib', name)).href

test('F13 ChainClaims 在跨进程同步锁内读-校验-接管-发布：陈旧认领不会搬走活记录，并发只出一个持有者', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f13-owners-'))
  const chainId = 'chain-x'
  const path = join(dir, `${chainId}.json`)
  const lockPath = `${path}.lock`
  const dead = new ChainClaims(dir)
  assert.equal(dead.claim(chainId), true)
  dead.crash()
  const stale = JSON.parse(readFileSync(path, 'utf8'))
  const a = new ChainClaims(dir)
  const b = new ChainClaims(dir)
  t.after(() => { a.releaseAll(); b.releaseAll() })

  // A live holder of the claim lock keeps the stale record untouched; when a fresh record is published under that
  // lock, the waiting instance yields without moving or deleting it.
  const savedWait = CLAIM_LOCK.waitMs
  CLAIM_LOCK.waitMs = 40
  try {
    writeFileSync(lockPath, `${process.ppid}\n`)
    assert.equal(a.claim(chainId), false, 'cannot touch the claim while another relayd holds the claim lock')
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).instance, dead.instance, 'the stale record is untouched')
    writeFileSync(path, b.record)
    fs.unlinkSync(lockPath)
    assert.equal(a.claim(chainId), false, 'a fresh live record stays')
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).instance, b.instance)
    assert.equal(a.holds(chainId), false)
    assert.equal(b.holds(chainId), true)
    assert.equal(b.claim(chainId), true)

    // A claim lock left behind by a process that exited is taken over, serialized by a takeover claim.
    b.release(chainId)
    const gone = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true })
    const deadPid = gone.pid
    await new Promise(resolve => gone.on('exit', resolve))
    writeFileSync(lockPath, `${deadPid}\n`)
    assert.equal(a.claim(chainId), true, 'a dead lock holder is taken over safely')
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).instance, a.instance)
    assert.equal(fs.existsSync(lockPath), false, 'the claim lock is released')
    assert.equal(readdirSync(dir).some(name => name.includes('.takeover-') || name.endsWith('.lock')), false, 'no lock or takeover file is left behind')

    // Real processes race to take over the same stale record: exactly one wins every round.
    const RACER = `
import { ChainClaims } from '${libUrl('owner.js')}'
const [dir, chainId, startAt] = process.argv.slice(1)
const claims = new ChainClaims(dir)
while (Date.now() < Number(startAt)) {}
const held = claims.claim(chainId)
process.stdout.write(JSON.stringify({ held, instance: claims.instance }) + '\\n')
if (held) await new Promise(resolve => setTimeout(resolve, 500))
if (held) claims.release(chainId)
claims.releaseAll()
`
    for (let round = 0; round < 4; round += 1) {
      const id = `chain-race-${round}`
      const racePath = join(dir, `${id}.json`)
      CLAIM_LOCK.waitMs = 2000
      writeFileSync(racePath, JSON.stringify({ pid: deadPid, instance: 'dead-relayd', since: new Date().toISOString() }))
      const startAt = String(Date.now() + 500)
      const outputs = await Promise.all(Array.from({ length: 5 }, () => runNode(RACER, [dir, id, startAt])))
      const answers = outputs.map(text => JSON.parse(text.trim().split(/\r?\n/).at(-1)))
      const winners = answers.filter(answer => answer.held === true)
      assert.equal(winners.length, 1, `round ${round}: ${JSON.stringify(answers)}`)
      assert.equal(fs.existsSync(racePath), false, 'the winner released its claim')
      assert.equal(fs.existsSync(`${racePath}.lock`), false, 'no claim lock is left behind')
      assert.equal(readdirSync(dir).filter(name => name.startsWith(`${id}.json`) && name !== `${id}.json`).length, 0)
    }
  } finally {
    CLAIM_LOCK.waitMs = savedWait
  }

  // A plain stale takeover still works.
  const dead2 = new ChainClaims(dir)
  assert.equal(dead2.claim('chain-y'), true)
  dead2.crash()
  assert.equal(a.claim('chain-y'), true)
  assert.equal(b.claim('chain-y'), false)
  assert.equal(JSON.parse(readFileSync(join(dir, 'chain-y.json'), 'utf8')).instance, a.instance)
  assert.equal(stale.instance, dead.instance)
})

test('F13 notify-watch 定时回调捕获 claim 写盘异常：warn 去重、退避重试，stop 释放失败也不抛', async (t) => {
  const warnings = []
  const infos = []
  let attempts = 0
  let available = false
  const engine = {
    config: { notifyWebhook: 'https://example.invalid/hook' },
    status: () => [],
    info: message => infos.push(message),
    warn: message => warnings.push(message),
    onNotice: undefined,
    claims: {
      claim() {
        attempts += 1
        if (!available) throw new Error('ENOSPC: no space left on device')
        return true
      },
      release() {},
    },
  }
  const home = mkdtempSync(join(tmpdir(), 'relay-f13-notify-'))
  const stop = startNotificationWatch({}, engine, home, { notifier: { deliver: async () => 'sent' }, claimRetryFirstMs: 120, claimRetryMaxMs: 240 })
  let stopped = false
  t.after(() => { if (!stopped) stop() })
  // The interval calls run synchronously; a claim write failure must not escape it.
  assert.doesNotThrow(() => { stop.run() })
  assert.equal(attempts, 1)
  assert.equal(warnings.filter(line => /could not claim/.test(line)).length, 1, warnings.join('\n'))
  assert.match(warnings.find(line => /could not claim/.test(line)), /ENOSPC/)
  // A second scan with the same failure is not warned again and keeps the backoff pending.
  assert.doesNotThrow(() => { stop.run() })
  assert.equal(attempts, 2)
  assert.equal(warnings.filter(line => /could not claim/.test(line)).length, 1, 'the same failure is warned once')
  // It retries by itself after the backoff; the successful claim enables the watch.
  available = true
  assert.ok(await until(() => attempts >= 3), `no retry: ${attempts}`)
  assert.ok(infos.some(line => /notify: on/.test(line)))
  // Releasing the duty on stop can fail the same way: it is a warning, not an exception.
  engine.claims.release = () => { throw new Error('EROFS: read-only file system') }
  assert.doesNotThrow(() => { stop(); stopped = true })
  assert.ok(warnings.some(line => /could not release the notification duty/.test(line)), warnings.join('\n'))
})

test('F13 feishu-service 定时 claim 写盘异常被捕获：warn 去重、退避重试，dispose 释放失败不抛', async (t) => {
  const warnings = []
  let attempts = 0
  const claims = {
    instance: 'relay-f13-instance',
    claim() {
      attempts += 1
      if (attempts <= 2) throw new Error('EROFS: read-only file system')
      return true
    },
    release() {},
    holderElsewhere: () => undefined,
  }
  const engine = {
    config: { feishuEnabled: true, feishuAppId: 'cli_test', feishuAppSecret: 'secret_test', feishuChatId: 'oc_test', feishuApprovers: 'ou_owner' },
    status: () => [],
    warn: message => warnings.push(message),
    info: () => {},
    onNotice: undefined,
    claims,
  }
  const home = mkdtempSync(join(tmpdir(), 'relay-f13-feishu-'))
  let watch
  assert.doesNotThrow(() => {
    watch = startFeishuWatch({}, engine, {}, home, { loadSdk: async () => { throw new Error('sdk not installed for test') }, claimRetryFirstMs: 40, claimRetryMaxMs: 80 })
  })
  t.after(() => { try { watch?.dispose() } catch { /* disposed in the test */ } })
  assert.equal(attempts, 1, 'the initial duty claim was tried')
  const dutyWarnings = () => warnings.filter(line => /could not update the Feishu duty claim/.test(line))
  assert.equal(dutyWarnings().length, 1, warnings.join('\n'))
  assert.match(dutyWarnings()[0], /EROFS/)
  assert.ok(await until(() => attempts >= 3), `no retry: ${attempts}`)
  await sleep(20)
  assert.equal(dutyWarnings().length, 1, 'the same failure is warned once across retries')
  // A failed release on dispose is a warning, not an exception out of the timer/disposer.
  claims.release = () => { throw new Error('EACCES: permission denied') }
  assert.doesNotThrow(() => { watch.dispose() })
  assert.ok(warnings.some(line => /could not release the Feishu duty claim/.test(line)), warnings.join('\n'))
})

test('F13 RelayLocks 读不出来不把空表写回，损坏的改名留存后重建（#6 M8），保留其他 DSH 的锁/队列/mail', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'relay-f13-locks-'))
  const path = join(home, 'locks.json')
  const clock = { at: Date.parse('2026-12-26T10:00:00Z') }
  const warnings = []
  const make = (file = path) => {
    const locks = new RelayLocks({ path: file, now: () => clock.at, warn: text => warnings.push(text), alive: () => true })
    t.after(() => locks.dispose())
    return locks
  }
  const corrupt = '{"version":1,"locks":[{"key":"machine:heavy","name":"heavy"'
  writeFileSync(path, corrupt)
  const locks = make()
  assert.ok(warnings.some(line => /could not be read/.test(line)), warnings.join('\n'))
  assert.doesNotThrow(() => locks.status('c1'))
  assert.doesNotThrow(() => locks.waitOf('mine'))
  assert.equal(readFileSync(path, 'utf8'), corrupt, 'reads never write an empty table over it')
  assert.equal((await locks.acquire({ sessionId: 'mine', chainId: 'c1', name: 'mine', scope: 'machine' })).held, true)
  const kept = fs.readdirSync(home).filter(name => name.startsWith('locks.json.corrupt-'))
  assert.equal(kept.length, 1)
  assert.equal(readFileSync(join(home, kept[0]), 'utf8'), corrupt, 'the corrupt file is kept byte for byte as it was')
  assert.ok(warnings.some(line => line.includes(kept[0])), warnings.join('\n'))
  // Damaged once more: what this relayd last read of it stands.
  writeFileSync(path, '[]')
  assert.equal((await locks.acquire({ sessionId: 'other', chainId: 'c1', name: 'mine', scope: 'machine' })).held, false)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).locks.find(lock => lock.name === 'mine').holder, 'mine')

  // A file that cannot be read at all (a directory stands for EBUSY/EPERM/EISDIR): no overwrite either.
  const dirPath = join(home, 'locks-as-directory')
  mkdirSync(dirPath)
  const onDir = make(dirPath)
  await assert.rejects(onDir.acquire({ sessionId: 'mine', chainId: 'c1', name: 'other', scope: 'machine' }))
  assert.equal(fs.statSync(dirPath).isDirectory(), true, 'the unreadable path was not replaced')

  // Once the file is readable again, another DSH's lock, queue and mail survive our change.
  const otherOwner = { pid: process.pid, instance: 'other-dsh' }
  const valid = JSON.stringify({
    version: 1,
    locks: [{ key: 'machine:port-3000', name: 'port-3000', scope: 'machine', chainId: null, holder: 'other-session', holderOwner: otherOwner, takenAt: clock.at, leaseMs: 600_000, expiresAt: clock.at + 600_000, waiters: [{ sessionId: 'other-waiter', owner: otherOwner, leaseMs: 600_000, since: clock.at }] }],
    mail: [{ to: 'other-dsh', pid: process.pid, kind: 'grant', sessionId: 'other-waiter', lock: { name: 'port-3000' } }],
  })
  writeFileSync(path, valid)
  const taken = await locks.acquire({ sessionId: 'mine', chainId: 'c1', name: 'mine', scope: 'chain' })
  assert.equal(taken.held, true)
  const saved = JSON.parse(readFileSync(path, 'utf8'))
  const otherLine = saved.locks.find(lock => lock.key === 'machine:port-3000')
  assert.ok(otherLine, 'the other DSH lock is preserved')
  assert.equal(otherLine.holder, 'other-session')
  assert.deepEqual(otherLine.waiters.map(waiter => waiter.sessionId), ['other-waiter'], 'the other DSH queue is preserved')
  assert.ok(saved.mail.some(item => item.to === 'other-dsh' && item.sessionId === 'other-waiter'), 'the other DSH mail is preserved')
  assert.ok(saved.locks.some(lock => lock.key === 'chain:c1:mine' && lock.holder === 'mine'))
})

test('F13 RelayLocks.give 续期保留首次 takenAt，heldMs 与共享锁 CPU 基线正确', async (t) => {
  const clock = { at: Date.parse('2026-12-26T10:00:00Z') }
  const logs = []
  const gate = new MachineGate({ machine: { cores: 4, memoryGb: 16 }, freeGb: () => 8, times: () => ({ total: 0, idle: 0 }), everyMs: 2 ** 30 })
  const locks = new RelayLocks({ now: () => clock.at, gate, log: (kind, sessionId, detail) => logs.push({ kind, sessionId, ...detail }) })
  t.after(() => { locks.dispose(); gate.close() })
  const request = { sessionId: 'a1', chainId: 'c', name: 'heavy', scope: 'machine', leaseMinutes: 1 }
  assert.equal((await locks.acquire(request)).held, true)
  const key = 'machine:heavy:a1'
  const first = locks.locks.get(key).takenAt
  assert.equal(first, clock.at)
  clock.at += 30_000
  const renewed = await locks.acquire(request)
  assert.equal(renewed.renewed, true)
  const held = locks.locks.get(key)
  assert.equal(held.takenAt, first, 'renewing keeps the first takenAt')
  assert.equal(held.expiresAt, clock.at + 60_000, 'the lease itself is extended')
  assert.equal(locks.shares()[0].takenAt, first, 'the CPU observation baseline is still the first grant')
  clock.at += 20_000
  assert.equal((await locks.release(request)).released, true)
  const released = logs.filter(entry => entry.kind === 'released' && entry.sessionId === 'a1').at(-1)
  assert.equal(released.heldMs, 50_000, 'heldMs counts from the first grant, not from the renewal')
})

const ALONE_WRITER = `
import { AloneCommands } from '${libUrl('machine.js')}'
import { sharedFilesSettled } from '${libUrl('shared-file.js')}'
const [path, tag] = process.argv.slice(1)
const alone = new AloneCommands({ path })
for (let i = 0; i < 10; i += 1) {
  alone.add('p-' + tag, tag + '-' + i, i % 2 === 0 ? 'machine' : 'project')
  alone.add('shared', tag + '-shared-' + i, 'project')
}
await sharedFilesSettled()
`
function runNode(code, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    let err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', reject)
    child.on('exit', code => (code === 0 ? resolve(out) : reject(new Error(`child exited ${code}: ${err}`))))
  })
}

test('F13 AloneCommands 同一路径多实例交替 add 不互相覆盖，跨进程在文件锁内合并写回', async () => {
  const home = mkdtempSync(join(tmpdir(), 'relay-f13-alone-'))
  const memPath = join(home, 'alone-memory.json')
  const one = new AloneCommands({ path: memPath })
  const two = new AloneCommands({ path: memPath })
  one.add('p', 'one', 'project')
  two.add('p', 'two', 'machine')
  one.add('p', 'three', 'project')
  assert.deepEqual([one.scopeOf('p', 'one'), one.scopeOf('p', 'two'), two.scopeOf('p', 'three')], ['project', 'machine', 'project'])
  await sharedFilesSettled()
  assert.deepEqual(JSON.parse(readFileSync(memPath, 'utf8')).commands.map(item => item.command).sort(), ['one', 'three', 'two'])

  const path = join(home, 'alone-cross.json')
  await Promise.all([runNode(ALONE_WRITER, [path, 'a']), runNode(ALONE_WRITER, [path, 'b'])])
  const saved = JSON.parse(readFileSync(path, 'utf8')).commands
  const names = new Set(saved.map(item => item.command))
  assert.equal(saved.length, 40, `lost an update: ${saved.length} of 40 commands kept`)
  for (const tag of ['a', 'b']) {
    for (let i = 0; i < 10; i += 1) {
      assert.ok(names.has(`${tag}-${i}`), `lost ${tag}-${i}`)
      assert.ok(names.has(`${tag}-shared-${i}`), `lost ${tag}-shared-${i}`)
    }
  }
  const fresh = new AloneCommands({ path })
  assert.equal(fresh.scopeOf('p-a', 'a-2'), 'machine')
  assert.equal(fresh.scopeOf('p-a', 'a-1'), 'project')
})

test('F13 freeMemoryGb 在 macOS 异步采样并约 1 秒复用，不同步 spawn', () => {
  const calls = []
  const callbacks = []
  const clock = { at: 10_000 }
  const sample = freeMemorySampler({
    platform: 'darwin',
    fallback: () => 4,
    now: () => clock.at,
    ttlMs: 1000,
    execFileImpl: (file, options, callback) => {
      calls.push({ file, options })
      callbacks.push(callback)
      return { unref() {} }
    },
  })
  assert.equal(sample(), 4, 'the first look falls back to what node reports while vm_stat is asked asynchronously')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].file, 'vm_stat')
  assert.equal(calls[0].options.timeout, 5000)
  callbacks[0](null, 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 65536.\nPages active: 1.\nPages inactive: 65536.\nPages speculative: 65536.\n')
  assert.equal(sample(), 3, 'the asynchronous reading is used once it arrives')
  assert.equal(calls.length, 1, 'within the reuse window there is no new probe')
  clock.at += 500
  assert.equal(sample(), 3)
  assert.equal(calls.length, 1)
  clock.at += 600
  assert.equal(sample(), 3, 'a stale reading serves until the new probe arrives')
  assert.equal(calls.length, 2, 'after the window a new probe starts asynchronously')
  assert.equal(sample(), 3)
  assert.equal(calls.length, 2, 'no stampede while a probe is in flight')
  callbacks[1](null, 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 131072.\nPages active: 1.\nPages inactive: 131072.\nPages speculative: 131072.\n')
  assert.equal(sample(), 6)
  const other = freeMemorySampler({ platform: 'linux', fallback: () => 7, execFileImpl: () => { throw new Error('not called') } })
  assert.equal(other(), 7)
})
