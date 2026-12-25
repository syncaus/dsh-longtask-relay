/**
 * P8: named locks sessions take before heavy work (a full test run, a build, a browser e2e), so parallel
 * sessions do not run them at once. A lock is held for a lease the holder renews by acquiring again; a holder
 * that retires, or whose lease runs out, passes it on. Waiters are queued and told when it is theirs, so
 * nobody polls. GitHub #82 E-F11: relayd keeps them in a file (`path`), so a restart (an upgrade) neither frees a lock
 * still in use nor forgets who waits for it.
 *
 * Review of 1.15.0 (H15): every DSH process on the machine (the desktop app and `dsh web`) keeps its locks in the same
 * file, so a machine lock is one lock for all of them. Every change runs inside the host's cross-process writer lock
 * (`withFileLock`) and starts by reading the file again. Holders and waiters carry the relayd they belong to
 * (`owner`): a session of another live relayd is not judged gone because this one does not know it, and a waiter of
 * another relayd whose turn came here is told through the file (`mail`), which its relayd reads within WATCH_MS.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

export const DEFAULT_LEASE_MINUTES = 30
export const MAX_LEASE_MINUTES = 240
/** How often a relayd looks at the shared file for its mail and for locks another relayd left behind. */
export const LOCK_WATCH = { ms: 2_000 }
const LOCK_WAIT_MS = 10_000

export class RelayLocks {
  /**
   * @param {{ now?: () => number, freeBytes?: () => number, alive?: (sessionId: string) => boolean, grant?: (sessionId: string, lock: object) => void }} options -
   *   alive: whether a session of this relayd can still hold a lock; grant: tell a waiter the lock is now theirs; short:
   *   tell a waiter whose turn came that memory is below what it asked for (it left the queue); path: the file the locks
   *   are kept in; owner: this relayd ({ pid, instance }); ownerLive: whether another relayd is still there;
   *   log: (kind, sessionId, detail) hears who waits (queued), takes (taken) and gives up (released) a lock, and for how long.
   */
  constructor({ now = Date.now, freeBytes = freemem, alive = () => true, grant = () => {}, short = () => {}, log = () => {}, path, warn = () => {}, owner = () => undefined, ownerLive = () => true } = {}) {
    this.now = now
    this.freeBytes = freeBytes
    this.alive = alive
    this.grant = grant
    this.short = short
    this.log = log
    this.path = path
    this.warn = warn
    this.owner = owner
    this.ownerLive = ownerLive
    /** @type {Map<string, { key: string, name: string, scope: string, chainId: string|null, holder: string|null, holderOwner?: object, expiresAt: number, leaseMs: number, waiters: Array<{ sessionId: string, owner?: object, leaseMs: number, minFreeMemoryGb?: number }> }>} */
    this.locks = new Map()
    /** Notices for waiters of other relayds: { to, kind: 'grant'|'short', sessionId, lock }. */
    this.mail = []
    /** Notices for this relayd's own sessions, told once the change that made them is saved. */
    this.outbox = []
    this.timers = new Map()
    this.queue = Promise.resolve()
    this.load()
    if (this.path !== undefined) {
      this.watch = setInterval(() => this.look(), LOCK_WATCH.ms)
      this.watch.unref?.()
    }
  }

  /** @private GitHub #82 E-F11: the locks as the file has them; a lease that ran out meanwhile passes on at the first look. */
  load() {
    if (this.path === undefined) return
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.locks = new Map()
    this.mail = []
    if (!existsSync(this.path)) return
    try {
      const saved = JSON.parse(readFileSync(this.path, 'utf8'))
      for (const lock of Array.isArray(saved?.locks) ? saved.locks : []) {
        if (typeof lock?.key !== 'string' || typeof lock.name !== 'string') continue
        this.locks.set(lock.key, { ...lock, waiters: Array.isArray(lock.waiters) ? lock.waiters.filter(waiter => typeof waiter?.sessionId === 'string').map(waiter => ({ since: this.now(), ...waiter })) : [] })
        if (typeof lock.holder === 'string') this.arm(this.locks.get(lock.key))
      }
      this.mail = Array.isArray(saved?.mail) ? saved.mail.filter(item => typeof item?.to === 'string' && typeof item.sessionId === 'string') : []
    } catch (error) {
      this.warn(`the relay locks could not be read; they start empty: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * @private One change of the locks: under the file lock, on what the file holds now, saved before it returns. Changes
   * of this relayd run one after another.
   * @template T
   * @param {() => T} change - the change.
   * @returns {Promise<T>}
   */
  transact(change) {
    const run = async () => {
      if (this.path === undefined) {
        const result = change()
        this.deliver()
        return result
      }
      mkdirSync(dirname(this.path), { recursive: true })
      return withFileLock(this.path, async () => {
        this.load()
        let result
        try {
          result = change()
          this.outbox.push(...this.takeMail())
          await writeFileAtomic(this.path, `${JSON.stringify({ version: 1, locks: [...this.locks.values()], mail: this.mail })}\n`, { mode: 0o600 })
        } catch (error) {
          this.outbox = []
          throw error
        }
        this.deliver()
        return result
      }, { waitMs: LOCK_WAIT_MS })
    }
    const result = this.queue.then(run)
    this.queue = result.catch(() => {})
    return result
  }

  /** The key of a lock: machine-wide, or one per chain. */
  static key(name, scope, chainId) {
    return scope === 'chain' ? `chain:${chainId}:${name}` : `machine:${name}`
  }

  /**
   * Take a lock, renew it, or queue for it.
   * @param {{ sessionId: string, chainId: string|null, name: string, scope: 'machine'|'chain', leaseMinutes?: number, minFreeMemoryGb?: number }} input - request.
   * @returns {Promise<object>} held: true with expiresAt, or held: false with why (holder, position, or memory).
   */
  acquire(input) {
    return this.transact(() => this.acquireNow(input))
  }

  /** @private */
  acquireNow({ sessionId, chainId, name, scope, leaseMinutes, minFreeMemoryGb }) {
    const leaseMs = Math.round(Math.min(MAX_LEASE_MINUTES, Math.max(1, leaseMinutes ?? DEFAULT_LEASE_MINUTES)) * 60_000)
    const key = RelayLocks.key(name, scope, chainId)
    const lock = this.settle(key) ?? { key, name, scope, chainId: scope === 'chain' ? chainId : null, holder: null, expiresAt: 0, leaseMs, waiters: [] }
    this.locks.set(key, lock)
    const owner = this.owner()
    if (lock.holder === sessionId) {
      this.give(lock, { sessionId, leaseMs, owner })
      return { held: true, renewed: true, ...this.view(lock) }
    }
    if (typeof minFreeMemoryGb === 'number' && minFreeMemoryGb > 0) {
      const freeGb = this.freeBytes() / 1024 ** 3
      if (freeGb < minFreeMemoryGb) {
        if (lock.holder === null && lock.waiters.length === 0) this.locks.delete(key)
        return { held: false, reason: 'memory', freeGb: Math.round(freeGb * 10) / 10, minFreeMemoryGb, ...this.view(lock) }
      }
    }
    if (lock.holder === null) {
      this.give(lock, { sessionId, leaseMs, ...(owner === undefined ? {} : { owner }) })
      return { held: true, ...this.view(lock) }
    }
    // GitHub #82 E-F11: the memory it asked for is checked again when its turn comes.
    const waiting = lock.waiters.find(waiter => waiter.sessionId === sessionId)
    // It asked again after its DSH restarted: the process its place was taken in is gone.
    if (waiting !== undefined && owner !== undefined) waiting.owner = owner
    if (waiting === undefined) {
      lock.waiters.push({ sessionId, leaseMs, since: this.now(), ...(owner === undefined ? {} : { owner }), ...(typeof minFreeMemoryGb === 'number' && minFreeMemoryGb > 0 ? { minFreeMemoryGb } : {}) })
      this.note('queued', sessionId, { name: lock.name, scope: lock.scope, holder: lock.holder, position: lock.waiters.length })
    }
    return { held: false, reason: 'held', position: lock.waiters.findIndex(waiter => waiter.sessionId === sessionId) + 1, ...this.view(lock) }
  }

  /**
   * Give a lock up (or leave its queue); the next waiter gets it.
   * @returns {Promise<{ released: boolean }>} whether the caller held it or waited for it.
   */
  release({ sessionId, chainId, name, scope }) {
    return this.transact(() => {
      const lock = this.settle(RelayLocks.key(name, scope, chainId))
      if (lock === undefined) return { released: false }
      const left = this.leaveLine(lock, sessionId)
      if (lock.holder !== sessionId) {
        this.drop(lock)
        return { released: left }
      }
      this.passOn(lock, 'released')
      this.drop(lock)
      return { released: true }
    })
  }

  /** Free every lock a session holds and leave every queue: it retired. */
  releaseAll(sessionId) {
    return this.transact(() => {
      for (const lock of [...this.locks.values()]) {
        this.leaveLine(lock, sessionId)
        if (lock.holder === sessionId) this.passOn(lock, 'its session ended')
        this.drop(lock)
      }
    })
  }

  /** @private Take a session out of a lock's line; whether it stood in it. */
  leaveLine(lock, sessionId) {
    const waiter = lock.waiters.find(item => item.sessionId === sessionId)
    if (waiter === undefined) return false
    lock.waiters = lock.waiters.filter(item => item !== waiter)
    this.note('left', sessionId, { name: lock.name, scope: lock.scope, waitedMs: this.now() - waiter.since })
    return true
  }

  /** @private Said once the change it is part of is saved. */
  note(kind, sessionId, detail) {
    this.outbox.push({ log: kind, sessionId, detail })
  }

  /**
   * GitHub #127 9: the lock a session has waited for longest, if it stands in a line. A place taken in a
   * process that is gone is none: its turn would pass by.
   * @param {string} sessionId - the session.
   * @returns {{ name: string, holder: string|null, since: number }|undefined}
   */
  waitOf(sessionId) {
    if (this.path !== undefined) this.load()
    return [...this.locks.values()]
      .flatMap(lock => lock.waiters.filter(waiter => waiter.sessionId === sessionId && this.there(sessionId, waiter.owner)).map(waiter => ({ name: lock.name, holder: lock.holder, since: waiter.since })))
      .sort((a, b) => a.since - b.since)[0]
  }

  /**
   * The locks a chain's sessions can see: the machine's and the chain's own. Read from the file without its lock (a
   * commit is a rename); a lock whose holder ran out or is gone shows as passed on, and the change follows at once.
   */
  status(chainId) {
    if (this.path === undefined) {
      const views = [...this.locks.keys()]
        .map(key => this.settle(key))
        .filter(lock => lock !== undefined && (lock.scope === 'machine' || lock.chainId === chainId))
        .map(lock => this.view(lock))
      this.deliver()
      return views
    }
    this.load()
    const stale = [...this.locks.values()].filter(lock => this.due(lock))
    if (stale.length > 0) void this.transact(() => this.settleAll()).catch(error => this.warn(`could not pass on the relay locks: ${error instanceof Error ? error.message : String(error)}`))
    return [...this.locks.values()]
      .filter(lock => lock.scope === 'machine' || lock.chainId === chainId)
      .map(lock => (this.due(lock) ? { ...this.view(lock), holder: null, expiresAt: null } : this.view(lock)))
  }

  view(lock) {
    return {
      name: lock.name,
      scope: lock.scope,
      holder: lock.holder,
      expiresAt: lock.holder === null ? null : new Date(lock.expiresAt).toISOString(),
      waiting: lock.waiters.map(waiter => waiter.sessionId),
    }
  }

  /** @private Whether a record belongs to this relayd (a record without one predates H15, or the locks are in memory). */
  mine(owner) {
    return owner === undefined || this.owner() === undefined || owner.instance === this.owner().instance
  }

  /**
   * @private Whether this relayd answers for a session: its own, or one a relayd before it in this process recorded
   * (the plugin reloaded; the session lives on in the host) and that it knows.
   */
  local(sessionId, owner) {
    return this.mine(owner) || (owner.pid === process.pid && this.alive(sessionId))
  }

  /** @private Whether a session can still hold a lock: one this relayd answers for while it is there, another's while that relayd lives. */
  there(sessionId, owner) {
    return this.local(sessionId, owner) ? this.alive(sessionId) : this.ownerLive(owner)
  }

  /** @private Whether a held lock has to pass on: its lease ran out or its holder is gone. */
  due(lock) {
    return lock.holder !== null && (lock.expiresAt <= this.now() || !this.there(lock.holder, lock.holderOwner))
  }

  /** A lock with its holder checked: an expired lease or a gone holder passes it on. Undefined when unused. */
  settle(key) {
    const lock = this.locks.get(key)
    if (lock === undefined) return undefined
    if (this.due(lock)) this.passOn(lock, lock.expiresAt <= this.now() ? 'its lease ran out' : 'its session ended')
    return this.drop(lock)
  }

  /** @private */
  settleAll() {
    for (const key of [...this.locks.keys()]) this.settle(key)
  }

  /** @private An unused lock leaves the file; undefined then. */
  drop(lock) {
    if (lock.holder !== null || lock.waiters.length > 0) return lock
    this.locks.delete(lock.key)
    return undefined
  }

  passOn(lock, why) {
    if (lock.holder !== null) this.note('released', lock.holder, { name: lock.name, scope: lock.scope, ...(lock.takenAt === undefined ? {} : { heldMs: this.now() - lock.takenAt }), why })
    lock.holder = null
    delete lock.holderOwner
    clearTimeout(this.timers.get(lock.key))
    this.timers.delete(lock.key)
    while (lock.waiters.length > 0) {
      const next = lock.waiters.shift()
      if (!this.there(next.sessionId, next.owner)) continue
      const freeGb = this.freeBytes() / 1024 ** 3
      if (typeof next.minFreeMemoryGb === 'number' && freeGb < next.minFreeMemoryGb) {
        this.send({ kind: 'short', sessionId: next.sessionId, owner: next.owner, lock: { ...this.view(lock), freeGb: Math.round(freeGb * 10) / 10, minFreeMemoryGb: next.minFreeMemoryGb } })
        continue
      }
      this.give(lock, next, this.now() - next.since)
      this.send({ kind: 'grant', sessionId: next.sessionId, owner: next.owner, lock: this.view(lock) })
      return
    }
  }

  give(lock, { sessionId, leaseMs, owner }, waitedMs = 0) {
    lock.holder = sessionId
    lock.takenAt = this.now()
    if (owner === undefined) delete lock.holderOwner
    else lock.holderOwner = owner
    lock.leaseMs = leaseMs
    lock.expiresAt = this.now() + leaseMs
    this.arm(lock)
    this.note('taken', sessionId, { name: lock.name, scope: lock.scope, waitedMs })
  }

  /** @private Tell a waiter now, or through the file when it belongs to another relayd. */
  send({ kind, sessionId, owner, lock }) {
    if (this.local(sessionId, owner)) this.outbox.push({ kind, sessionId, lock })
    else this.mail.push({ to: owner.instance, pid: owner.pid, kind, sessionId, lock })
  }

  /** @private Tell what the last change decided for this relayd's sessions. */
  deliver() {
    const items = this.outbox
    this.outbox = []
    for (const { log, detail, kind, sessionId, lock } of items) {
      try {
        if (log !== undefined) this.log(log, sessionId, detail)
        else if (kind === 'grant') this.grant(sessionId, lock)
        else this.short(sessionId, lock)
      } catch {
        /* the waiter is told on its next acquire */
      }
    }
  }

  /** @private The mail addressed to this relayd, taken out of the file. */
  takeMail() {
    const self = this.owner()?.instance
    if (self === undefined) return []
    const mine = this.mail.filter(item => item.to === self)
    this.mail = this.mail.filter(item => item.to !== self && this.ownerLive({ instance: item.to, pid: item.pid }))
    return mine
  }

  /** @private The watch: mail for this relayd, or a lock that has to pass on, makes a change. */
  look() {
    let saved
    try {
      saved = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch {
      return
    }
    const self = this.owner()?.instance
    const mail = Array.isArray(saved?.mail) && saved.mail.some(item => item?.to === self)
    const stale = (Array.isArray(saved?.locks) ? saved.locks : []).some(lock => typeof lock?.holder === 'string' && this.due(lock))
    if (mail || stale) void this.transact(() => this.settleAll()).catch(error => this.warn(`could not pass on the relay locks: ${error instanceof Error ? error.message : String(error)}`))
  }

  /** At the lease's end the lock passes on even when nobody asks about it. */
  arm(lock) {
    clearTimeout(this.timers.get(lock.key))
    const timer = setTimeout(() => {
      void this.transact(() => this.settle(lock.key)).catch(error => this.warn(`could not pass on the relay lock ${lock.name}: ${error instanceof Error ? error.message : String(error)}`))
    }, Math.max(0, lock.expiresAt - this.now()) + 50)
    timer.unref?.()
    this.timers.set(lock.key, timer)
  }

  dispose() {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    clearInterval(this.watch)
  }
}
