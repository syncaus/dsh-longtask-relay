/**
 * P8: named locks sessions take before heavy work (a full test run, a build, a browser e2e), so parallel
 * sessions do not run them at once. A lock is held for a lease the holder renews by acquiring again; a holder
 * that retires, or whose lease runs out, passes it on. Waiters are queued and told when it is theirs, so
 * nobody polls. GitHub #82 E-F11: relayd keeps them in a file (`path`), so a restart (an upgrade) neither frees a lock
 * still in use nor forgets who waits for it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { freemem } from 'node:os'
import { dirname } from 'node:path'
import { assertWritable } from './fence.js'

export const DEFAULT_LEASE_MINUTES = 30
export const MAX_LEASE_MINUTES = 240

export class RelayLocks {
  /**
   * @param {{ now?: () => number, freeBytes?: () => number, alive?: (sessionId: string) => boolean, grant?: (sessionId: string, lock: object) => void }} options -
   *   alive: whether a session can still hold a lock; grant: tell a waiter the lock is now theirs; short: tell a waiter
   *   whose turn came that memory is below what it asked for (it left the queue); path: the file the locks are kept in.
   */
  constructor({ now = Date.now, freeBytes = freemem, alive = () => true, grant = () => {}, short = () => {}, path, warn = () => {} } = {}) {
    this.now = now
    this.freeBytes = freeBytes
    this.alive = alive
    this.grant = grant
    this.short = short
    this.path = path
    this.warn = warn
    /** @type {Map<string, { key: string, name: string, scope: string, chainId: string|null, holder: string|null, expiresAt: number, leaseMs: number, waiters: Array<{ sessionId: string, leaseMs: number, minFreeMemoryGb?: number }> }>} */
    this.locks = new Map()
    this.timers = new Map()
    this.load()
  }

  /** @private GitHub #82 E-F11: the locks the relayd before this one kept; a lease that ran out meanwhile passes on at the first look. */
  load() {
    if (this.path === undefined || !existsSync(this.path)) return
    try {
      const saved = JSON.parse(readFileSync(this.path, 'utf8'))
      for (const lock of Array.isArray(saved?.locks) ? saved.locks : []) {
        if (typeof lock?.key !== 'string' || typeof lock.name !== 'string') continue
        this.locks.set(lock.key, { ...lock, waiters: Array.isArray(lock.waiters) ? lock.waiters.filter(waiter => typeof waiter?.sessionId === 'string') : [] })
        if (typeof lock.holder === 'string') this.arm(this.locks.get(lock.key))
      }
    } catch (error) {
      this.warn(`the relay locks could not be read; they start empty: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** @private */
  save() {
    if (this.path === undefined) return
    try {
      assertWritable('the relay locks')
      mkdirSync(dirname(this.path), { recursive: true })
      writeFileSync(`${this.path}.tmp`, `${JSON.stringify({ version: 1, locks: [...this.locks.values()] })}\n`)
      renameSync(`${this.path}.tmp`, this.path)
    } catch (error) {
      this.warn(`could not save the relay locks: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** The key of a lock: machine-wide, or one per chain. */
  static key(name, scope, chainId) {
    return scope === 'chain' ? `chain:${chainId}:${name}` : `machine:${name}`
  }

  /**
   * Take a lock, renew it, or queue for it.
   * @param {{ sessionId: string, chainId: string|null, name: string, scope: 'machine'|'chain', leaseMinutes?: number, minFreeMemoryGb?: number }} input - request.
   * @returns {object} held: true with expiresAt, or held: false with why (holder, position, or memory).
   */
  acquire({ sessionId, chainId, name, scope, leaseMinutes, minFreeMemoryGb }) {
    const leaseMs = Math.round(Math.min(MAX_LEASE_MINUTES, Math.max(1, leaseMinutes ?? DEFAULT_LEASE_MINUTES)) * 60_000)
    const key = RelayLocks.key(name, scope, chainId)
    const lock = this.settle(key) ?? { key, name, scope, chainId: scope === 'chain' ? chainId : null, holder: null, expiresAt: 0, leaseMs, waiters: [] }
    this.locks.set(key, lock)
    if (lock.holder === sessionId) {
      lock.leaseMs = leaseMs
      lock.expiresAt = this.now() + leaseMs
      this.arm(lock)
      this.save()
      return { held: true, renewed: true, ...this.view(lock) }
    }
    if (typeof minFreeMemoryGb === 'number' && minFreeMemoryGb > 0) {
      const freeGb = this.freeBytes() / 1024 ** 3
      if (freeGb < minFreeMemoryGb) return { held: false, reason: 'memory', freeGb: Math.round(freeGb * 10) / 10, minFreeMemoryGb, ...this.view(lock) }
    }
    if (lock.holder === null) {
      this.give(lock, sessionId, leaseMs)
      this.save()
      return { held: true, ...this.view(lock) }
    }
    // GitHub #82 E-F11: the memory it asked for is checked again when its turn comes.
    if (!lock.waiters.some(waiter => waiter.sessionId === sessionId)) lock.waiters.push({ sessionId, leaseMs, ...(typeof minFreeMemoryGb === 'number' && minFreeMemoryGb > 0 ? { minFreeMemoryGb } : {}) })
    this.save()
    return { held: false, reason: 'held', position: lock.waiters.findIndex(waiter => waiter.sessionId === sessionId) + 1, ...this.view(lock) }
  }

  /**
   * Give a lock up (or leave its queue); the next waiter gets it.
   * @returns {{ released: boolean }} whether the caller held it or waited for it.
   */
  release({ sessionId, chainId, name, scope }) {
    const lock = this.settle(RelayLocks.key(name, scope, chainId))
    if (lock === undefined) return { released: false }
    const queued = lock.waiters.length
    lock.waiters = lock.waiters.filter(waiter => waiter.sessionId !== sessionId)
    if (lock.holder !== sessionId) {
      this.save()
      return { released: lock.waiters.length < queued }
    }
    this.passOn(lock)
    return { released: true }
  }

  /** Free every lock a session holds and leave every queue: it retired. */
  releaseAll(sessionId) {
    for (const lock of [...this.locks.values()]) {
      lock.waiters = lock.waiters.filter(waiter => waiter.sessionId !== sessionId)
      if (lock.holder === sessionId) this.passOn(lock)
    }
    this.save()
  }

  /** The locks a chain's sessions can see: the machine's and the chain's own. */
  status(chainId) {
    return [...this.locks.keys()]
      .map(key => this.settle(key))
      .filter(lock => lock !== undefined && (lock.scope === 'machine' || lock.chainId === chainId))
      .map(lock => this.view(lock))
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

  /** A lock with its holder checked: an expired lease or a gone holder passes it on. Undefined when unused. */
  settle(key) {
    const lock = this.locks.get(key)
    if (lock === undefined) return undefined
    if (lock.holder !== null && (lock.expiresAt <= this.now() || !this.alive(lock.holder))) this.passOn(lock)
    if (lock.holder === null && lock.waiters.length === 0) {
      this.locks.delete(key)
      this.save()
      return undefined
    }
    return lock
  }

  passOn(lock) {
    lock.holder = null
    clearTimeout(this.timers.get(lock.key))
    this.timers.delete(lock.key)
    while (lock.waiters.length > 0) {
      const next = lock.waiters.shift()
      if (!this.alive(next.sessionId)) continue
      const freeGb = this.freeBytes() / 1024 ** 3
      if (typeof next.minFreeMemoryGb === 'number' && freeGb < next.minFreeMemoryGb) {
        try {
          this.short(next.sessionId, { ...this.view(lock), freeGb: Math.round(freeGb * 10) / 10, minFreeMemoryGb: next.minFreeMemoryGb })
        } catch {
          /* it finds out at its next acquire */
        }
        continue
      }
      this.give(lock, next.sessionId, next.leaseMs)
      this.save()
      try {
        this.grant(next.sessionId, this.view(lock))
      } catch {
        /* the waiter is told on its next acquire */
      }
      return
    }
    this.save()
  }

  give(lock, sessionId, leaseMs) {
    lock.holder = sessionId
    lock.leaseMs = leaseMs
    lock.expiresAt = this.now() + leaseMs
    this.arm(lock)
  }

  /** At the lease's end the lock passes on even when nobody asks about it. */
  arm(lock) {
    clearTimeout(this.timers.get(lock.key))
    const timer = setTimeout(() => this.settle(lock.key), Math.max(0, lock.expiresAt - this.now()) + 50)
    timer.unref?.()
    this.timers.set(lock.key, timer)
  }

  dispose() {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
}
