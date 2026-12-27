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
import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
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
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const current = readRecord(path)
      if (current !== undefined) {
        const record = parse(current)
        if (record?.instance === this.instance) return true
        if (holderLive(record)) return false
        // Gone (or unreadable): move it aside atomically, then check what was moved is the record judged dead.
        // Another relayd that published a fresh record meanwhile keeps it: it is put back and this one yields.
        const grave = `${path}.${this.instance}.${randomBytes(4).toString('hex')}.stale`
        try {
          renameSync(path, grave)
        } catch (error) {
          if (error?.code === 'ENOENT') continue
          throw error
        }
        const taken = readRecord(grave)
        if (taken !== current) {
          try {
            linkSync(grave, path)
          } catch (error) {
            if (error?.code !== 'EEXIST') {
              rmSync(grave, { force: true })
              throw error
            }
          }
          rmSync(grave, { force: true })
          return false
        }
        rmSync(grave, { force: true })
        continue
      }
      mkdirSync(this.dir, { recursive: true })
      const staged = `${path}.${this.instance}.${randomBytes(4).toString('hex')}.tmp`
      writeFileSync(staged, this.record)
      try {
        linkSync(staged, path)
        return true
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      } finally {
        rmSync(staged, { force: true })
      }
    }
    return parse(readRecord(path) ?? '')?.instance === this.instance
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
