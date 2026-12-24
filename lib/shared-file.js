/**
 * Review of 1.15.0 (H15): a JSON file under the DSH home that every DSH process on the machine writes (the chain
 * index, the feature fingerprints). Each change is a read-modify-write run inside the host's cross-process writer
 * lock (`withFileLock` of @deepseek-ai/dsh-atomic-write): the file is read again under the lock and the change applied
 * to what is there, so a change another process committed meanwhile is never overwritten. Readers stay lock-free (the
 * commit is a rename).
 *
 * The lock is asynchronous and the callers are not: a change is queued and committed in the background, and a read in
 * this process sees the file with its queued changes applied. A change must therefore be a function of the document
 * that can be applied twice (set or drop one entry). One queue per file and process, whichever object asks.
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { writesFenced } from './fence.js'

/** How long a commit waits for another process's lock before it tries again later. */
const LOCK_WAIT_MS = 10_000
const RETRY_MS = 1_000

const files = new Map()

/**
 * The queue of one file in this process.
 * @param {string} file - path of the file.
 * @param {{ load: () => object, store: (document: object) => void }} io - read the document (never throws) and commit it.
 * @returns {SharedFile}
 */
export function sharedFile(file, io) {
  let entry = files.get(file)
  if (entry === undefined) {
    entry = new SharedFile(file)
    files.set(file, entry)
  }
  entry.io = io
  return entry
}

class SharedFile {
  constructor(file) {
    this.file = file
    /** @type {Array<(document: object) => object>} */
    this.pending = []
    this.tail = Promise.resolve()
    this.retry = undefined
    this.warn = message => console.warn(`[longtask-relay] ${message}`)
  }

  /** The document as this process will leave it: the file with the queued changes applied. */
  view() {
    let document = this.io.load()
    for (const change of this.pending) document = change(document)
    return document
  }

  /**
   * Queue one change and start committing it.
   * @param {(document: object) => object} change - returns the changed document.
   */
  change(change) {
    this.pending.push(change)
    void this.flush()
  }

  /** Resolves once every change queued so far is committed (or its commit failed and waits to be tried again). */
  flush() {
    this.tail = this.tail.then(() => this.commit()).catch((error) => {
      this.warn(`could not write ${this.file}; trying again: ${error instanceof Error ? error.message : String(error)}`)
      if (this.retry === undefined) {
        this.retry = setTimeout(() => {
          this.retry = undefined
          void this.flush()
        }, RETRY_MS)
        this.retry.unref?.()
      }
    })
    return this.tail
  }

  async commit() {
    // claude-relay (L28): a relayd that lost its lock writes nothing more; its successor owns the file.
    if (writesFenced()) this.pending.length = 0
    if (this.pending.length === 0) return
    mkdirSync(dirname(this.file), { recursive: true })
    await withFileLock(this.file, async () => {
      const changes = this.pending.slice()
      let document = this.io.load()
      for (const change of changes) document = change(document)
      this.io.store(document)
      this.pending.splice(0, changes.length)
    }, { waitMs: LOCK_WAIT_MS })
  }
}

/**
 * Wait until every shared file of this process has committed what was queued (tests, and a process about to exit).
 * @returns {Promise<void>}
 */
export async function sharedFilesSettled() {
  const busy = [...files.values()].filter(entry => entry.pending.length > 0)
  await Promise.all(busy.map(entry => entry.flush()))
}
