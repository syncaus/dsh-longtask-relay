/**
 * Review of 1.15.0 (H15): one claim file per chain, so that two DSH processes on the same data (the desktop app and
 * `dsh web`) never both drive a chain. Modelled on the host's `claimOwnerHost`: the record names a pid and an
 * instance, is written beside the claim and linked into place (a link publishes the whole file or fails because the
 * name exists), and a record whose process is gone is removed and claimed again.
 *
 * Within one process every relayd keeps its instance in `liveInstances`: a record naming this pid is held while that
 * instance is live (tests run two hosts in one process), and reclaimable once it is not.
 */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'

/** Instances of the relayd live in this process. */
const liveInstances = new Set()

/** How often a process looks for chains whose holder is gone (H15: taken over within 60 seconds). */
export const CLAIM_WATCH = { ms: 15_000 }

/** Whether a process is running. */
export function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

const readRecord = (path) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

const parse = (text) => {
  try {
    const record = JSON.parse(text)
    return Number.isInteger(record?.pid) && typeof record.instance === 'string' ? record : undefined
  } catch {
    return undefined
  }
}

/** Whether a parsed record ({ pid, instance }) names a relayd that is still there. */
export function holderLive(record) {
  if (record === undefined) return false
  if (record.pid === process.pid) return liveInstances.has(record.instance)
  return processAlive(record.pid)
}

/** How long a claim waits for the short cross-process claim lock before yielding (overridable in tests). */
export const CLAIM_LOCK = { waitMs: 2_000 }
const sleepCell = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = ms => { Atomics.wait(sleepCell, 0, 0, ms) }

/** The record of a claim lock whose holder process is proven gone, or undefined (alive, this process, or cut short). */
function deadLockRecord(lockPath) {
  let record
  try {
    record = readFileSync(lockPath, 'utf8')
  } catch {
    return undefined
  }
  if (!/^\d+\n$/.test(record)) return undefined
  const pid = Number(record.trim())
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid) return undefined
  try {
    process.kill(pid, 0)
    return undefined
  } catch (error) {
    return error?.code === 'ESRCH' ? record : undefined
  }
}

/**
 * Remove a claim lock left behind by a process that exited, serialized by a claim named after the dead record: only
 * one contender removes it, and only when the lock still holds that same dead record (never a fresh holder's).
 */
function takeOverDeadLock(lockPath) {
  const record = deadLockRecord(lockPath)
  if (record === undefined) return false
  const claim = `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
  try {
    closeSync(openSync(claim, 'wx', 0o600))
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'EPERM') return false
    throw error
  }
  try {
    if (deadLockRecord(lockPath) !== record) return false
    try {
      unlinkSync(lockPath)
    } catch {
      return false
    }
    return true
  } finally {
    try { unlinkSync(claim) } catch { /* already gone */ }
  }
}

/**
 * The synchronous equivalent of the host's withFileLock for the short claim critical section: a lock file created
 * exclusively in the same folder serializes every relayd process. A lock whose holder exited is taken over safely.
 * @param {string} file - the claim file the lock protects.
 * @param {() => boolean} fn - read, check, take over and publish while holding the lock.
 * @returns {boolean} false when the lock could not be had within the wait; fn's result otherwise.
 */
function withClaimLock(file, fn) {
  const lockPath = `${file}.lock`
  const deadline = Date.now() + CLAIM_LOCK.waitMs
  let delay = 5
  for (;;) {
    let fd
    try {
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error
      if (error?.code === 'EPERM') {
        // Windows may report a lock just released as EPERM; retry briefly, otherwise it is real contention.
        if (deadLockRecord(lockPath) === undefined && !(() => { try { readFileSync(lockPath); return true } catch { return false } })()) throw error
      }
      if (takeOverDeadLock(lockPath)) continue
    }
    if (fd !== undefined) {
      try {
        writeSync(fd, `${process.pid}\n`)
      } finally {
        closeSync(fd)
      }
      break
    }
    if (Date.now() >= deadline) return false
    sleepSync(delay)
    delay = Math.min(delay * 2, 50)
  }
  try {
    return fn()
  } finally {
    try { unlinkSync(lockPath) } catch { /* already gone */ }
  }
}

/** The claims of one relayd. */
export class ChainClaims {
  /** @param {string} dir - directory of the claim files (shared by every process on the same DSH home). */
  constructor(dir) {
    this.dir = dir
    this.instance = randomBytes(9).toString('base64url')
    this.record = JSON.stringify({ pid: process.pid, instance: this.instance, since: new Date().toISOString() })
    liveInstances.add(this.instance)
  }

  path(chainId) {
    return join(this.dir, `${chainId}.json`)
  }

  /**
   * The holder of a chain, when it is another live relayd; undefined when this one holds it or nobody does.
   * @param {string} chainId - chain identity.
   * @returns {{ pid: number, instance: string, since?: string }|undefined}
   */
  holderElsewhere(chainId) {
    const record = parse(readRecord(this.path(chainId)) ?? '')
    if (record === undefined || record.instance === this.instance) return undefined
    return holderLive(record) ? record : undefined
  }

  /** Whether the chain's claim file names this relayd. */
  holds(chainId) {
    return parse(readRecord(this.path(chainId)) ?? '')?.instance === this.instance
  }

  /**
   * Take the chain's claim, or keep it: true when this relayd holds it afterwards.
   * @param {string} chainId - chain identity.
   * @returns {boolean}
   */
  claim(chainId) {
    if (!liveInstances.has(this.instance)) return false
    const path = this.path(chainId)
    mkdirSync(this.dir, { recursive: true })
    return withClaimLock(path, () => {
      const current = readRecord(path)
      if (current !== undefined) {
        const record = parse(current)
        if (record?.instance === this.instance) return true
        if (holderLive(record)) return false
        // Gone (or unreadable): while holding the cross-process claim lock nobody else reads, removes or publishes it.
        try {
          unlinkSync(path)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
      const staged = `${path}.${this.instance}.${randomBytes(4).toString('hex')}.tmp`
      writeFileSync(staged, this.record)
      try {
        linkSync(staged, path)
        return true
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error
        return parse(readRecord(path) ?? '')?.instance === this.instance
      } finally {
        rmSync(staged, { force: true })
      }
    })
  }

  /** Give up one claim, when this relayd holds it. */
  release(chainId) {
    const path = this.path(chainId)
    if (parse(readRecord(path) ?? '')?.instance !== this.instance) return
    try { unlinkSync(path) } catch { /* already gone */ }
  }

  /** Give up every claim this relayd holds (the process is closing the plugin). */
  releaseAll() {
    liveInstances.delete(this.instance)
    let names = []
    try {
      names = readdirSync(this.dir).filter(name => name.endsWith('.json'))
    } catch {
      return
    }
    for (const name of names) {
      const path = join(this.dir, name)
      const current = readRecord(path)
      if (parse(current ?? '')?.instance !== this.instance) continue
      try { unlinkSync(path) } catch { /* already gone */ }
    }
  }

  /** Test seam: this relayd stops as a crash would, leaving its claim files behind. */
  crash() {
    liveInstances.delete(this.instance)
  }
}
