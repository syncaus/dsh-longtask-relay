// F22: a claim lock left empty / half written by a crash, or a takeover marker left by a crashed process, must not
// block claiming for ever; the pid lock is published atomically and valid holders still exclude others.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CLAIM_LOCK, ChainClaims } from '../../lib/owner.js'

const deadProcess = async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true })
  const pid = child.pid
  await new Promise(resolve => child.on('exit', resolve))
  return pid
}
const old = new Date(Date.now() - 60_000)

test('F22 stale empty/partial lock files and stale takeover markers are recovered; valid locks still exclude', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f22-'))
  const claims = new ChainClaims(dir)
  const savedWait = CLAIM_LOCK.waitMs
  CLAIM_LOCK.waitMs = 300
  t.after(() => { CLAIM_LOCK.waitMs = savedWait; claims.releaseAll(); rmSync(dir, { recursive: true, force: true }) })

  // (1) An empty lock file left by a crash while creating the pid lock: old enough to be surely abandoned.
  const c1 = 'chain-empty'
  const lock1 = `${join(dir, `${c1}.json`)}.lock`
  writeFileSync(lock1, '')
  utimesSync(lock1, old, old)
  assert.equal(claims.claim(c1), true, 'an old empty .lock is taken over')
  assert.equal(existsSync(lock1), false, 'the recovered lock is released after claiming')
  assert.equal(JSON.parse(readFileSync(join(dir, `${c1}.json`), 'utf8')).instance, claims.instance)
  assert.equal(readdirSync(dir).some(name => name.includes('.takeover-') || name.endsWith('.stage') || name.includes('.lock')), false, 'no lock candidate, takeover or stage file left behind')
  claims.release(c1)

  // (2) A half-written pid ("12" with no newline) looks like a crash between create and write.
  const c2 = 'chain-partial'
  const lock2 = `${join(dir, `${c2}.json`)}.lock`
  writeFileSync(lock2, '12')
  utimesSync(lock2, old, old)
  assert.equal(claims.claim(c2), true, 'an old half-written .lock is taken over')
  assert.equal(existsSync(lock2), false)
  claims.release(c2)

  // (3) A takeover marker left by a process that died while taking over a dead holder's lock.
  const deadPid = await deadProcess()
  const c3 = 'chain-marker'
  const lock3 = `${join(dir, `${c3}.json`)}.lock`
  const record = `${deadPid}\n`
  writeFileSync(lock3, record)
  const marker = `${lock3}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  writeFileSync(marker, `${deadPid}\n`)
  assert.equal(claims.claim(c3), true, 'a dead takeover marker does not block the takeover')
  assert.equal(existsSync(lock3), false, 'the dead holder lock is gone')
  assert.equal(existsSync(marker), false, 'the stale marker is cleared')
  assert.equal(JSON.parse(readFileSync(join(dir, `${c3}.json`), 'utf8')).instance, claims.instance)
  claims.release(c3)

  // (4) A live holder (another process, here the parent test runner) still excludes this one.
  const c4 = 'chain-live'
  const lock4 = `${join(dir, `${c4}.json`)}.lock`
  writeFileSync(lock4, `${process.ppid}\n`)
  assert.equal(claims.claim(c4), false, 'a live pid lock is not stolen')
  assert.equal(readFileSync(lock4, 'utf8'), `${process.ppid}\n`, 'the live lock is untouched')
})

test('F22 a write failure while publishing the lock leaves no lock or half file behind, and a later claim succeeds', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f22-write-'))
  const claims = new ChainClaims(dir)
  const savedPublish = CLAIM_LOCK.publish
  t.after(() => { CLAIM_LOCK.publish = savedPublish; claims.releaseAll(); rmSync(dir, { recursive: true, force: true }) })
  let attempts = 0
  CLAIM_LOCK.publish = (path, content) => {
    attempts += 1
    if (attempts === 1) {
      writeFileSync(path, '') // the file exists, then the write fails as a full disk would
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    }
    return savedPublish(path, content)
  }
  assert.throws(() => claims.claim('chain-write'), /ENOSPC/)
  assert.deepEqual(readdirSync(dir).filter(name => name.includes('.lock') || name.endsWith('.stage') || name.endsWith('.tmp')), [], 'the half-published candidate was removed')
  assert.equal(claims.claim('chain-write'), true, 'a later claim works once writing is possible again')
  assert.equal(existsSync(join(dir, 'chain-write.json.lock')), false)
  assert.equal(readdirSync(dir).filter(name => name.includes('.lock') || name.endsWith('.stage')).length, 0)
})

test('F22 two real processes racing for a stale legacy lock: exactly one is the holder', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f22-race-'))
  const deadPid = await deadProcess()
  const chainId = 'chain-race'
  writeFileSync(join(dir, `${chainId}.json`), JSON.stringify({ pid: deadPid, instance: 'dead-relayd', since: new Date().toISOString() }))
  writeFileSync(join(dir, `${chainId}.json.lock`), `${deadPid}\n`)
  const ownerUrl = new URL('../../lib/owner.js', import.meta.url).href
  const racer = [
    `import { ChainClaims } from ${JSON.stringify(ownerUrl)}`,
    `const [dir, chainId, startAt] = process.argv.slice(1)`,
    `const claims = new ChainClaims(dir)`,
    `while (Date.now() < Number(startAt)) {}`,
    `const held = claims.claim(chainId)`,
    `process.stdout.write(JSON.stringify({ held, instance: claims.instance }) + '\\n')`,
    `if (held) await new Promise(resolve => setTimeout(resolve, 300))`,
    `if (held) claims.release(chainId)`,
    `claims.releaseAll()`,
  ].join('\n')
  const runOne = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', racer, dir, chainId, String(Date.now() + 300)], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve(JSON.parse(out.trim().split(/\r?\n/).at(-1))) : reject(new Error(`racer exit ${code}`)))
  })
  try {
    const answers = await Promise.all([runOne(), runOne()])
    assert.equal(answers.filter(answer => answer.held === true).length, 1, `exactly one winner: ${JSON.stringify(answers)}`)
    assert.equal(readdirSync(dir).filter(name => name.includes('.lock') || name.includes('.stage')).length, 0, 'no lock generation or stage file is left after the winner releases')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('F22 two real processes calling withClaimLock in rounds are never inside the critical section at the same time', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f22-mutex-'))
  const log = join(dir, 'inside.log')
  const ownerUrl = new URL('../../lib/owner.js', import.meta.url).href
  const worker = [
    `import { withClaimLock } from ${JSON.stringify(ownerUrl)}`,
    `import { appendFileSync } from 'node:fs'`,
    `const [file, log, rounds, startAt] = process.argv.slice(1)`,
    `while (Date.now() < Number(startAt)) {}`,
    `for (let i = 0; i < Number(rounds); i += 1) {`,
    `  const ok = withClaimLock(file, () => {`,
    `    appendFileSync(log, 'enter ' + process.pid + '\\n')`,
    `    const until = Date.now() + 6`,
    `    while (Date.now() < until) {}`,
    `    appendFileSync(log, 'exit ' + process.pid + '\\n')`,
    `    return true`,
    `  })`,
    `  if (!ok) { appendFileSync(log, 'timeout ' + process.pid + '\\n'); process.exitCode = 2; break }`,
    `}`,
  ].join('\n')
  const runOne = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', worker, join(dir, 'x.json'), log, '12', String(Date.now() + 250)], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`mutex worker exit ${code}`)))
  })
  try {
    await Promise.all([runOne(), runOne()])
    const lines = readFileSync(log, 'utf8').trim().split(/\r?\n/)
    assert.ok(lines.length > 0)
    assert.equal(lines.some(line => line.startsWith('timeout')), false, 'nobody timed out')
    let inside = null
    let enters = 0
    for (const line of lines) {
      const [what, pid] = line.split(' ')
      if (what === 'enter') {
        assert.equal(inside, null, `process ${pid} entered while ${inside} was still inside`)
        inside = pid
        enters += 1
      } else if (what === 'exit') {
        assert.equal(inside, pid, `process ${pid} exited without holding the lock`)
        inside = null
      }
    }
    assert.equal(inside, null)
    assert.equal(enters, 24, 'every round of both processes entered')
    assert.equal(readdirSync(dir).filter(name => name.includes('.lock') || name.endsWith('.stage')).length, 0, 'no lock candidate left behind')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('F22 a contender paused between reading and publishing its ticket is visible as choosing: nobody enters past it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-f22-choosing-'))
  const log = join(dir, 'inside.log')
  const signal = join(dir, 'q-paused')
  const go = join(dir, 'go')
  const ownerUrl = new URL('../../lib/owner.js', import.meta.url).href
  const crit = (who) => [
    `appendFileSync(log, 'enter ${who} ' + process.pid + '\\n')`,
    `const until = Date.now() + 60`,
    `while (Date.now() < until) {}`,
    `appendFileSync(log, 'exit ${who} ' + process.pid + '\\n')`,
    `return true`,
  ]
  const qScript = [
    `import { CLAIM_LOCK, withClaimLock } from ${JSON.stringify(ownerUrl)}`,
    `import { appendFileSync, existsSync, writeFileSync } from 'node:fs'`,
    `const [file, log, signal, go] = process.argv.slice(1)`,
    `CLAIM_LOCK.beforePublish = () => { writeFileSync(signal, String(process.pid)); while (!existsSync(go)) {} }`,
    `const ok = withClaimLock(file, () => { ${crit('Q').join('; ')} })`,
    `if (!ok) process.exitCode = 2`,
  ].join('\n')
  const pScript = [
    `import { withClaimLock } from ${JSON.stringify(ownerUrl)}`,
    `import { appendFileSync } from 'node:fs'`,
    `const [file, log] = process.argv.slice(1)`,
    `const ok = withClaimLock(file, () => { ${crit('P').join('; ')} })`,
    `if (!ok) process.exitCode = 2`,
  ].join('\n')
  const runChild = (script, args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true })
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`choosing worker exit ${code}`)))
  })
  try {
    const lockFile = join(dir, 'x.json')
    const q = runChild(qScript, [lockFile, log, signal, go])
    for (let i = 0; i < 400 && !existsSync(signal); i += 1) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(existsSync(signal), true, 'Q announced choosing and paused before publishing its ticket')
    const p = runChild(pScript, [lockFile, log])
    await new Promise(resolve => setTimeout(resolve, 180))
    const beforeGo = existsSync(log) ? readFileSync(log, 'utf8') : ''
    assert.equal(beforeGo.includes('enter P'), false, 'P did not enter while Q was between choosing and publishing its ticket')
    writeFileSync(go, 'go')
    await Promise.all([q, p])
    const lines = readFileSync(log, 'utf8').trim().split(/\r?\n/)
    assert.equal(lines.filter(line => line.startsWith('enter')).length, 2, 'both entered once')
    let inside = null
    for (const line of lines) {
      const [what, who] = line.split(' ')
      if (what === 'enter') { assert.equal(inside, null, `${who} entered while ${inside} was inside`); inside = who } else { assert.equal(inside, who); inside = null }
    }
    assert.equal(inside, null)
    assert.equal(readdirSync(dir).filter(name => name.includes('.lock') || name.endsWith('.stage')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
