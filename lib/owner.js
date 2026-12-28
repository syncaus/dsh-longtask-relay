/**
 * Review of 1.15.0 (H15): one claim file per chain, so that two DSH processes on the same data (the desktop app and
 * `dsh web`) never both drive a chain. Modelled on the host's `claimOwnerHost`: the record names a pid and an
 * instance, is written beside the claim and linked into place (a link publishes the whole file or fails because the
 * name exists), and a record whose process is gone is removed and claimed again.
 *
 * Within one process every relayd keeps its instance in `liveInstances`: a record naming this pid is held while that
 * instance is live (tests run two hosts in one process), and reclaimable once it is not.
 */
import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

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

/**
 * How long a claim waits for the short cross-process claim lock before yielding, and how old a damaged lock (an empty
 * or half-written pid from a crash) must be before it is taken as left behind. Overridable in tests.
 */
export const CLAIM_LOCK = {
  waitMs: 2_000,
  malformedMs: 5_000,
  /** Test seam: publish one lock candidate (a complete pid record) under a fresh unique name. */
  publish(path, content) { return publishExclusive(path, content) },
  /** Test seam: called after this contender announced "choosing" and before it reads the tickets / publishes one. */
  beforePublish: null,
}
const sleepCell = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = ms => { Atomics.wait(sleepCell, 0, 0, ms) }

/** Publish a complete small file at `path` only when no file is there: a staged copy linked into place (atomic, no
 *  empty or half-written window). returns false when `path` already exists. */
function publishExclusive(path, content) {
  const staged = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.stage`
  try {
    writeFileSync(staged, content, { mode: 0o600 })
    try {
      linkSync(staged, path)
      return true
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      if (error?.code === 'EPERM') {
        try { readFileSync(path); return false } catch { /* not there: a real error */ }
      }
      throw error
    }
  } catch (error) {
    throw error
  } finally {
    try { rmSync(staged, { force: true }) } catch { /* best effort */ }
  }
}

/**
 * F22: Lamport's bakery algorithm over files, with its choosing phase. Each contender first publishes a "choosing"
 * marker (a complete pid file via `publishExclusive`: staged copy + atomic link, never an empty file filled afterwards),
 * then reads the live tickets, takes max+1 as its ticket and removes its choosing marker. It enters only when no other
 * live choosing marker is visible and no live ticket is ordered before its own by (number, token). A contender paused
 * before publishing its ticket is therefore visible as "choosing" and nobody enters past it; a newcomer always takes a
 * number above every ticket it saw, so it cannot overtake a holder. `<file>.lock` is the legacy ticket number 0.
 */
const CANDIDATE = /^(\d+)-(\d+)-([0-9a-f]+)$/
function lockCandidate(name, base) {
  if (name === base) return { kind: 'ticket', number: 0, token: '' }
  if (name.startsWith(`${base}.gen-`)) {
    const match = CANDIDATE.exec(name.slice(base.length + 5))
    if (match !== null) return { kind: 'ticket', number: Number(match[1]), token: `${match[2]}-${match[3]}` }
  }
  if (name.startsWith(`${base}.choosing-`)) return { kind: 'choosing', number: 0, token: name.slice(base.length + 10) }
  return null
}

/** The tokens of the lock candidates this process holds right now. */
const ownTokens = new Set()

/** 'busy' (live pid or a damaged file younger than malformedMs), 'dead' (safe to clean), or 'missing' (read raced a cleanup). */
function lockGenerationState(file, token) {
  let mtimeMs
  try { mtimeMs = statSync(file).mtimeMs } catch (error) { return error?.code === 'ENOENT' ? 'missing' : 'busy' }
  let record
  try { record = readFileSync(file, 'utf8') } catch (error) { return error?.code === 'ENOENT' ? 'missing' : 'busy' }
  const match = /^(\d+)\n$/.exec(record)
  const pid = match === null ? Number.NaN : Number(match[1])
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return Date.now() - mtimeMs < CLAIM_LOCK.malformedMs ? 'busy' : 'dead'
  // DSH #6 M7: a claim is taken without a pause, so a candidate of this pid that is not held now was left behind: by a
  // clean-up that failed, or by a process that had the pid before. It would shut this process out until it ends.
  if (pid === process.pid) return token === '' || ownTokens.has(token) ? 'busy' : 'dead'
  try {
    process.kill(pid, 0)
    return 'busy'
  } catch (error) {
    return error?.code === 'ESRCH' ? 'dead' : 'busy'
  }
}

/**
 * The synchronous equivalent of the host's withFileLock for the short claim critical section: the smallest live
 * candidate serializes every relayd process. A candidate whose holder exited is ignored and cleaned.
 * @param {string} file - the claim file the lock protects.
 * @param {() => boolean} fn - read, check, take over and publish while holding the lock.
 * @returns {boolean} false when the lock could not be had within the wait; fn's result otherwise.
 */
export function withClaimLock(file, fn) {
  const token = `${String(process.pid).padStart(8, '0')}-${randomBytes(4).toString('hex')}`
  ownTokens.add(token)
  try {
    return contend(file, fn, token)
  } finally {
    ownTokens.delete(token)
  }
}

/** @private withClaimLock under the name `token`. */
function contend(file, fn, token) {
  const lockPath = `${file}.lock`
  const dir = dirname(lockPath)
  const base = basename(lockPath)
  mkdirSync(dir, { recursive: true })
  const deadline = Date.now() + CLAIM_LOCK.waitMs
  let delay = 5
  /**
   * A consistent view of the live choosing markers and tickets: the same directory names before and after reading
   * every candidate, and no candidate vanished while it was read. A candidate created or removed during the read makes
   * the attempt retry, so a marker removed between readdir and read is never silently dropped from the snapshot.
   * Returns null when no stable view could be had before the deadline.
   */
  const look = () => {
    for (;;) {
      let names
      try { names = readdirSync(dir).sort() } catch { names = [] }
      const choosing = []
      const tickets = []
      const dead = []
      let vanished = false
      for (const name of names) {
        const candidate = lockCandidate(name, base)
        if (candidate === null) continue
        const candidatePath = join(dir, name)
        const state = lockGenerationState(candidatePath, candidate.token)
        if (state === 'missing') { vanished = true; break }
        if (state === 'dead') { dead.push(candidatePath); continue }
        ;(candidate.kind === 'choosing' ? choosing : tickets).push({ ...candidate, file: candidatePath })
      }
      if (vanished) { if (Date.now() >= deadline) return null; sleepSync(1); continue }
      let after
      try { after = readdirSync(dir).sort() } catch { after = null }
      if (after === null || after.length !== names.length || after.some((name, index) => name !== names[index])) {
        if (Date.now() >= deadline) return null
        sleepSync(1)
        continue
      }
      for (const deadPath of dead) { try { unlinkSync(deadPath) } catch { /* already gone */ } }
      return { choosing, tickets }
    }
  }

  const choosingPath = `${lockPath}.choosing-${token}`
  let chosen = false
  try {
    chosen = CLAIM_LOCK.publish(choosingPath, `${process.pid}\n`)
  } catch (error) {
    try { unlinkSync(choosingPath) } catch { /* nothing of ours was left */ }
    throw error
  }
  if (!chosen) {
    try { unlinkSync(choosingPath) } catch { /* not ours */ }
    return false
  }
  let ticketPath
  let ticketNumber
  try {
    // Announced as choosing: others wait for us. A contender paused here is visible in the directory and cannot be
    // overtaken by a newcomer; a crash leaves a dead choosing file that `look` cleans.
    if (typeof CLAIM_LOCK.beforePublish === 'function') CLAIM_LOCK.beforePublish({ lockPath, token })
    const before = look()
    if (before === null) return false
    ticketNumber = Math.max(1, ...before.tickets.map(ticket => ticket.number + 1))
    ticketPath = `${lockPath}.gen-${String(ticketNumber).padStart(8, '0')}-${token}`
    let published = false
    try {
      published = CLAIM_LOCK.publish(ticketPath, `${process.pid}\n`)
    } catch (error) {
      try { unlinkSync(ticketPath) } catch { /* publish left nothing of ours */ }
      throw error
    }
    if (!published) {
      try { unlinkSync(ticketPath) } catch { /* not ours */ }
      return false
    }
  } finally {
    try { unlinkSync(choosingPath) } catch { /* already gone */ }
  }
  try {
    for (;;) {
      const state = look()
      if (state === null) {
        if (Date.now() >= deadline) return false
        sleepSync(Math.min(delay, 5))
        continue
      }
      const othersChoosing = state.choosing.some(marker => marker.file !== choosingPath)
      const earlierTicket = state.tickets.some(ticket => ticket.file !== ticketPath
        && (ticket.number < ticketNumber || (ticket.number === ticketNumber && ticket.token < token)))
      if (!othersChoosing && !earlierTicket) {
        try {
          for (const name of readdirSync(dir)) {
            if (name.startsWith(`${base}.takeover-`)) { try { unlinkSync(join(dir, name)) } catch { /* already gone */ } }
          }
        } catch { /* best effort */ }
        return fn()
      }
      if (Date.now() >= deadline) return false
      sleepSync(delay)
      delay = Math.min(delay * 2, 50)
    }
  } finally {
    try { unlinkSync(ticketPath) } catch { /* already gone */ }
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
    // DSH #6 E1: nobody takes a claim from a live instance, so its own record settles it; asked on every session event.
    if (this.holds(chainId)) return true
    const path = this.path(chainId)
    mkdirSync(this.dir, { recursive: true })
    return withClaimLock(path, () => {
      const current = readRecord(path)
      if (current !== undefined) {
        const record = parse(current)
        if (record?.instance === this.instance) return true
        if (holderLive(record)) return false
        // F13: the stale claim is taken over with an atomic rename to a unique grave inside the cross-process claim
        // lock (nobody else reads, removes or publishes while it is held), then the grave is removed. A crash between
        // the two leaves only a uniquely named grave, never a partially removed or competing live claim.
        const grave = `${path}.stale-${this.instance}-${randomBytes(4).toString('hex')}`
        try {
          renameSync(path, grave)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        rmSync(grave, { force: true })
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
    if (parse(readRecord(path) ?? '')?.instance !== this.instance) {
      this.finishDeferredRelease()
      return
    }
    try { unlinkSync(path) } catch { /* already gone */ }
    this.finishDeferredRelease()
  }

  /**
   * F09: after a deferred releaseAll kept a claim (an in-flight aftercare create settling under its claim), retire the
   * instance only once its last kept claim is gone, so another relayd cannot take the duty meanwhile.
   */
  finishDeferredRelease() {
    if (this.deferredRelease !== true) return
    let names = []
    try { names = readdirSync(this.dir).filter(name => name.endsWith('.json')) } catch { /* directory gone */ }
    for (const name of names) {
      if (parse(readRecord(join(this.dir, name)) ?? '')?.instance === this.instance) return
    }
    this.deferredRelease = false
    liveInstances.delete(this.instance)
  }

  /**
   * Give up every claim this relayd holds (the process is closing the plugin).
   * @param {{ keep?: string[] }} [options] - F09: claim ids to keep until their own release (aftercare duty settling).
   */
  releaseAll({ keep = [] } = {}) {
    const kept = new Set(keep)
    let names = []
    try {
      names = readdirSync(this.dir).filter(name => name.endsWith('.json'))
    } catch {
      liveInstances.delete(this.instance)
      return
    }
    let deferred = false
    for (const name of names) {
      const path = join(this.dir, name)
      const current = readRecord(path)
      if (parse(current ?? '')?.instance !== this.instance) continue
      if (kept.has(name.slice(0, -'.json'.length))) {
        deferred = true
        continue
      }
      try { unlinkSync(path) } catch { /* already gone */ }
    }
    if (deferred) this.deferredRelease = true
    else {
      this.deferredRelease = false
      liveInstances.delete(this.instance)
    }
  }

  /** Test seam: this relayd stops as a crash would, leaving its claim files behind. */
  crash() {
    liveInstances.delete(this.instance)
  }
}
