/**
 * Host-level fingerprint of each chain's feature list.
 *
 * The truth source lives in the workspace, so a session can edit `features.json`
 * directly. The fingerprint is kept outside the workspace (next to the chain
 * index) and records every frozen `id + title`; any later deletion, rename, or
 * unannounced addition is caught on the next checkpoint, handoff, or finish.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { relayHome } from './home.js'
import { assertWritable } from './fence.js'

/** Feature fingerprints keyed by chain id. */
export class ChainFingerprints {
  /**
   * @param {string} homeDir - the DSH home directory.
   */
  constructor(homeDir) {
    this.file = join(homeDir, 'fingerprints.json')
  }

  /** Default store under the running installation's home. */
  static default() {
    return new ChainFingerprints(relayHome())
  }

  /** Read the whole document, tolerating a missing or malformed file. */
  read() {
    let text
    try {
      text = readFileSync(this.file, 'utf8')
    } catch {
      return { version: 1, chains: {} }
    }
    let document
    try {
      document = JSON.parse(text)
    } catch {
      // Review of 1.15.0 (L05): an unreadable list is not taken as empty (the next write dropped every other chain's
      // entry): the last good copy is read instead.
      try {
        document = JSON.parse(readFileSync(`${this.file}.bak`, 'utf8'))
      } catch {
        return { version: 1, chains: {} }
      }
    }
    if (document === null || typeof document !== 'object'
      || document.chains === null || typeof document.chains !== 'object') {
      return { version: 1, chains: {} }
    }
    return document
  }

  /**
   * One chain's frozen list.
   * @param {string} chainId - chain identity.
   * @returns {{ features: Array<{ id: string, title: string }>, frozenAt: string }|undefined} fingerprint.
   */
  get(chainId) {
    const entry = this.read().chains[chainId]
    if (entry === null || typeof entry !== 'object' || !Array.isArray(entry.features)) return undefined
    return entry
  }

  /**
   * Freeze or refresh one chain's list.
   * @param {string} chainId - chain identity.
   * @param {Array<{ id: string, title: string }>} features - frozen entries.
   * @returns {void}
   */
  set(chainId, features) {
    const document = this.read()
    document.version = 1
    document.chains[chainId] = {
      features: features.map(feature => ({ id: String(feature.id), title: String(feature.title) })),
      frozenAt: new Date().toISOString(),
    }
    this.write(document)
  }

  /**
   * Drop one chain's fingerprint.
   * @param {string} chainId - chain identity.
   * @returns {void}
   */
  remove(chainId) {
    const document = this.read()
    if (document.chains[chainId] === undefined) return
    delete document.chains[chainId]
    this.write(document)
  }

  /** Persist the document atomically. */
  write(document) {
    assertWritable(this.file)
    mkdirSync(dirname(this.file), { recursive: true })
    const temporary = `${this.file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`)
    renameSync(temporary, this.file)
    writeFileSync(`${this.file}.bak`, `${JSON.stringify(document, null, 2)}\n`)
  }
}
