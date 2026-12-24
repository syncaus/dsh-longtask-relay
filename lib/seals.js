/**
 * Host-side seals of each chain's truth source.
 *
 * The truth source lives in the workspace, so a session (or a person) can edit
 * `relay.json`, `features.json`, `PLAN.md`, or `SPEC.md` without going through
 * the plugin. Every plugin write refreshes a copy kept outside the workspace;
 * every read compares the file on disk with that copy. A difference is recorded
 * as tampering: reads return the sealed copy, workspace writes for the chain are
 * refused, and only a human decision in the panel (restore or adopt) clears it.
 *
 * Contents are compared in canonical form (JSON with sorted keys, text with LF
 * line endings and no outer whitespace), so a checkout that rewrites line
 * endings is not tampering.
 */
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { relayHome } from './home.js'

/** On Windows a rename over an existing file can briefly fail while a scanner holds it open. */
function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      const retryable = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)
      if (!retryable || attempt >= 8) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1))
    }
  }
}

/**
 * Whether two truth directories are the same place. Windows paths compare without case,
 * so `C:\x` and `c:\x` are one directory, not a moved workspace.
 * @param {string} left - directory.
 * @param {string} right - directory.
 * @returns {boolean} true when they name the same directory.
 */
export function sameDir(left, right) {
  const normalize = value => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
  return normalize(left) === normalize(right)
}

/** Sealed text of a document that did not exist when the list was frozen; creating it later is a change. */
export const ABSENT = '\u0000absent'

/** Tail window read from an oversized host audit log. */
const AUDIT_TAIL_BYTES = 512 * 1024

/**
 * JSON text with object keys sorted at every level.
 * @param {unknown} value - JSON value.
 * @returns {string} canonical text.
 */
export function canonicalJson(value) {
  const walk = (input) => {
    if (Array.isArray(input)) return input.map(walk)
    if (input !== null && typeof input === 'object') {
      const out = {}
      for (const key of Object.keys(input).sort()) {
        if (input[key] !== undefined) out[key] = walk(input[key])
      }
      return out
    }
    return input
  }
  return JSON.stringify(walk(value))
}

/**
 * Text with LF line endings and no outer whitespace.
 * @param {unknown} text - file text.
 * @returns {string} canonical text.
 */
export function canonicalText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim()
}

/** Sealed files and how the panel names them. */
export const SEALED_FILES = Object.freeze(['relay.json', 'features.json', 'PLAN.md', 'SPEC.md'])

/** One chain's seal, as persisted. */
function emptyEntry(chainId) {
  return {
    version: 1,
    chainId,
    relay: null,
    features: null,
    plan: null,
    spec: null,
    armedAt: null,
    approvedCommands: {},
    /** P6: per approved command, the hash of each script it ran when approved. */
    approvedScripts: {},
    /** Commands a human trusted for the rest of the chain: test/script changes no longer take their approval back. */
    trustedCommands: {},
    /** Review of 1.15.0 (M28): per approved command, the shell it was approved to run in ('pwsh' or 'sh'). */
    commandShells: {},
    tamper: null,
    trashed: false,
    pausedGoals: [],
  }
}

/** Seals keyed by chain id, one file per chain under the DSH home. */
export class SealStore {
  /**
   * @param {string} homeDir - the DSH home directory.
   */
  constructor(homeDir) {
    this.dir = join(homeDir, 'seals')
    this.auditDir = join(homeDir, 'audit')
    /** @type {Map<string, object>} */
    this.cache = new Map()
    /** H15 / P36: the relayd's per-chain write fence (throws for a chain another DSH holds); none in a bare store. */
    this.fence = undefined
  }

  /** Default store under the running installation's home. */
  static default() {
    return new SealStore(relayHome())
  }

  /** Path of one chain's seal file. */
  file(chainId) {
    return join(this.dir, `${chainId}.json`)
  }

  /**
   * One chain's seal, or undefined when none was written yet.
   * Review of 1.15.0 (L05): a malformed file is not read as missing (the next read re-sealed from disk and dropped the
   * tamper record and every approval): it is kept aside, the last good copy (`.bak`) is put back, and the chain is held
   * for a human (`tamper.sealDamaged`).
   * @param {string} chainId - chain identity.
   * @returns {object|undefined} seal entry.
   */
  get(chainId) {
    // The cache is keyed on the file's stat: another engine instance (an in-flight task of the
    // instance a reload replaced) may have written the seal since this one read it.
    let stamp
    try {
      const stat = statSync(this.file(chainId))
      stamp = `${stat.mtimeMs}:${stat.size}`
    } catch {
      this.cache.delete(chainId)
      return undefined
    }
    const cached = this.cache.get(chainId)
    if (cached !== undefined && cached.stamp === stamp) return cached.entry
    let entry
    let text
    try {
      text = readFileSync(this.file(chainId), 'utf8')
    } catch (error) {
      // Review of 1.15.0 (P10): a file another program holds for a moment (EBUSY, EPERM) is not damaged: what was read
      // before, or the last good copy, read only; nothing renamed, nothing held. With neither, the error stands.
      if (cached !== undefined) return cached.entry
      const backup = this.backupOf(chainId)
      if (backup !== undefined) return backup
      throw error
    }
    try {
      entry = JSON.parse(text)
    } catch {
      return this.recover(chainId)
    }
    if (entry === null || typeof entry !== 'object' || entry.chainId !== chainId) return this.recover(chainId)
    const normalized = { ...emptyEntry(chainId), ...entry }
    if (normalized.approvedCommands === null || typeof normalized.approvedCommands !== 'object' || Array.isArray(normalized.approvedCommands)) {
      normalized.approvedCommands = {}
    }
    if (normalized.trustedCommands === null || typeof normalized.trustedCommands !== 'object' || Array.isArray(normalized.trustedCommands)) {
      normalized.trustedCommands = {}
    }
    this.cache.set(chainId, { stamp, entry: normalized })
    return normalized
  }

  /**
   * Review of 1.15.0 (L05): a seal file that cannot be read: kept as `<file>.corrupt-<time>`, replaced by its last good
   * copy (or an empty seal when there is none), with a tamper record naming the damage, so nothing goes on until a human
   * looked (restore or adopt in the panel clears it). Undefined when the file cannot even be moved aside.
   * @param {string} chainId - chain identity.
   * @returns {object|undefined} the seal now.
   */
  recover(chainId) {
    const file = this.file(chainId)
    // P10: copied aside, not renamed: a rename that fails (the file held) left the seal to be overwritten empty.
    let kept = `${file}.corrupt-${Date.now()}`
    try {
      copyFileSync(file, kept)
    } catch {
      kept = null
    }
    const backup = this.backupOf(chainId)
    const entry = backup !== undefined ? { ...backup } : emptyEntry(chainId)
    const sealDamaged = { kept, restored: backup !== undefined, at: new Date().toISOString() }
    entry.tamper = { ...(entry.tamper ?? { detectedAt: sealDamaged.at, files: [] }), sealDamaged }
    try {
      this.put(entry)
    } catch {
      // Not written: the chain is still held by what this returns, and the next read tries again.
      return entry
    }
    this.cache.delete(chainId)
    return this.get(chainId)
  }

  /**
   * P10: the last good copy of one chain's seal (`.bak`), normalized, or undefined.
   * @param {string} chainId - chain identity.
   * @returns {object|undefined} seal entry.
   */
  backupOf(chainId) {
    let backup
    try {
      backup = JSON.parse(readFileSync(`${this.file(chainId)}.bak`, 'utf8'))
    } catch {
      return undefined
    }
    if (backup === null || typeof backup !== 'object' || backup.chainId !== chainId) return undefined
    const entry = { ...emptyEntry(chainId), ...backup }
    for (const key of ['approvedCommands', 'trustedCommands', 'approvedScripts', 'commandShells']) {
      if (entry[key] === null || typeof entry[key] !== 'object' || Array.isArray(entry[key])) entry[key] = {}
    }
    return entry
  }

  /**
   * Persist one chain's seal atomically.
   * @param {object} entry - complete entry.
   * @returns {object} the entry.
   */
  put(entry) {
    this.fence?.(entry.chainId)
    mkdirSync(this.dir, { recursive: true })
    const file = this.file(entry.chainId)
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(temporary, `${JSON.stringify(entry, null, 2)}\n`)
    renameWithRetry(temporary, file)
    // Review of 1.15.0 (L05): the last good copy, for a seal file a power cut or a disk fault leaves unreadable.
    try {
      writeFileSync(`${file}.bak`, `${JSON.stringify(entry, null, 2)}\n`)
    } catch { /* the seal itself is written */ }
    const stat = statSync(file)
    this.cache.set(entry.chainId, { stamp: `${stat.mtimeMs}:${stat.size}`, entry })
    return entry
  }

  /**
   * Change one chain's seal, creating it when missing.
   * @param {string} chainId - chain identity.
   * @param {(entry: object) => void} mutate - synchronous change.
   * @returns {object} the stored entry.
   */
  update(chainId, mutate) {
    const entry = { ...(this.get(chainId) ?? emptyEntry(chainId)) }
    entry.approvedCommands = Object.fromEntries(Object.entries(entry.approvedCommands ?? {}).map(([command, keys]) => [command, [...keys]]))
    entry.approvedScripts = { ...(entry.approvedScripts ?? {}) }
    entry.trustedCommands = { ...(entry.trustedCommands ?? {}) }
    entry.commandShells = { ...(entry.commandShells ?? {}) }
    mutate(entry)
    return this.put(entry)
  }

  /** Drop one chain's seal and host audit copy. */
  remove(chainId) {
    this.fence?.(chainId)
    this.cache.delete(chainId)
    rmSync(this.file(chainId), { force: true })
    rmSync(`${this.file(chainId)}.bak`, { force: true })
    rmSync(join(this.auditDir, `${chainId}.jsonl`), { force: true })
  }

  /**
   * Append one audit record to the host copy.
   * @param {string} chainId - chain identity.
   * @param {object} record - complete audit record.
   */
  appendAudit(chainId, record) {
    this.fence?.(chainId)
    mkdirSync(this.auditDir, { recursive: true })
    appendFileSync(join(this.auditDir, `${chainId}.jsonl`), `${JSON.stringify(record)}\n`)
  }

  /**
   * Newest host audit records, or undefined when this chain has no host copy.
   * @param {string} chainId - chain identity.
   * @param {number} limit - newest records to return.
   * @returns {Array<object>|undefined} records, oldest first.
   */
  readAudit(chainId, limit) {
    const path = join(this.auditDir, `${chainId}.jsonl`)
    if (!existsSync(path)) return undefined
    const size = statSync(path).size
    let text
    if (size <= AUDIT_TAIL_BYTES) {
      text = readFileSync(path, 'utf8')
    } else {
      const fd = openSync(path, 'r')
      try {
        const buffer = Buffer.alloc(AUDIT_TAIL_BYTES)
        readSync(fd, buffer, 0, AUDIT_TAIL_BYTES, size - AUDIT_TAIL_BYTES)
        text = buffer.toString('utf8')
      } finally {
        closeSync(fd)
      }
    }
    const records = []
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      try {
        records.push(JSON.parse(line))
      } catch {
        /* a truncated head line from a tail read */
      }
    }
    return records.slice(-limit)
  }
}

/** Raised by the guard when a write would land on a tampered chain. */
export const TAMPERED_CODE = 'truth_tampered'

/**
 * Read one workspace file as text, or undefined when it does not exist.
 * @param {string} path - absolute path.
 * @returns {string|undefined} text.
 */
function readMaybe(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Compares the workspace truth source with its seal on every read.
 * One instance per engine; every store the engine touches carries it.
 */
export class TruthGuard {
  /**
   * @param {SealStore} seals - seal store.
   * @param {{
   *   isFrozen?: (chainId: string) => boolean,
   *   onTamper?: (chainId: string, files: Array<string>, store: object) => void,
   *   onSealed?: (chainId: string, store: object, detail: object) => void,
   *   makeError: (code: string, message: string) => Error,
   *   warn?: (message: string) => void,
   * }} hooks - engine callbacks.
   */
  constructor(seals, hooks) {
    this.seals = seals
    this.hooks = hooks
    /** GitHub #63: chains whose skipped writes were already named in relayd.log. @type {Set<string>} */
    this.skippedNoted = new Set()
    /** Last stat seen per sealed document, so unchanged files are not hashed again. @type {Map<string, string>} */
    this.docStats = new Map()
  }

  /**
   * GitHub #44 / #63: a finished chain whose whole directory was removed (its worktree deleted) is read from its seal
   * and never written again: a write would create the directory anew, with only relay.json in it, and the missing
   * documents would read as tampering.
   * @param {string} chainId - chain identity.
   * @param {object} store - the chain store.
   * @param {string} [what] - the write about to be skipped, named once in relayd.log.
   * @returns {boolean} true when the write must not happen.
   */
  removedWhenDone(chainId, store, what) {
    const entry = this.seals.get(chainId)
    if (entry === undefined || entry.trashed === true || typeof entry.relay !== 'string') return false
    if (entry.truthDir !== undefined && !sameDir(entry.truthDir, store.truthDir)) return false
    if (JSON.parse(entry.relay).status !== 'done' || existsSync(join(store.truthDir, chainId))) return false
    if (what !== undefined && !this.skippedNoted.has(chainId)) {
      this.skippedNoted.add(chainId)
      this.hooks.warn?.(`the directory of done chain ${chainId} was removed (${join(store.truthDir, chainId)}): not writing ${what} there, nor anything after it; the chain is read from its seal`)
    }
    return true
  }

  /** The current tamper record of one chain, or null. */
  tamperOf(chainId) {
    return this.seals.get(chainId)?.tamper ?? null
  }

  /**
   * H15 / P36: refuse any write to a chain another DSH on this computer holds (the relayd's per-chain fence).
   * @param {string} chainId - chain identity.
   */
  assertHere(chainId) {
    this.hooks.fence?.(chainId)
  }

  /**
   * Refuse a workspace write for a chain with unresolved tampering.
   * @param {string} chainId - chain identity.
   */
  assertWritable(chainId) {
    this.assertHere(chainId)
    const tamper = this.tamperOf(chainId)
    if (tamper === null) return
    if (tamper.sealDamaged !== undefined && tamper.files.length === 0) {
      throw this.hooks.makeError(TAMPERED_CODE, `the seal of ${chainId} could not be read (kept as ${tamper.sealDamaged.kept}); ${tamper.sealDamaged.restored ? 'its last good copy was put back' : 'no good copy was left, so its approvals are gone'}; a human must look and restore or adopt it in the panel before the chain can continue`)
    }
    throw this.hooks.makeError(
      TAMPERED_CODE,
      `the truth source of ${chainId} was changed outside the plugin (${tamper.files.join(', ')}); `
      + 'a human must restore or adopt it in the panel before the chain can continue',
    )
  }

  /**
   * Record tampering of the named files once.
   * @param {string} chainId - chain identity.
   * @param {Array<string>} files - file names from {@link SEALED_FILES}.
   * @param {object} store - the store that found it.
   */
  flag(chainId, files, store) {
    const before = this.tamperOf(chainId)
    const known = new Set(before?.files ?? [])
    const added = files.filter(file => !known.has(file))
    if (added.length === 0) return
    const tamper = {
      detectedAt: before?.detectedAt ?? new Date().toISOString(),
      files: [...known, ...added],
    }
    this.seals.update(chainId, (entry) => { entry.tamper = tamper })
    try {
      this.hooks.onTamper?.(chainId, added, store)
    } catch {
      /* the seal already holds the record; the callback only reacts to it */
    }
  }

  /**
   * Seal a chain record the plugin just wrote.
   * @param {string} chainId - chain identity.
   * @param {object} record - the record written.
   */
  sealChain(chainId, record, store) {
    this.seals.update(chainId, (entry) => {
      entry.relay = canonicalJson(record)
      entry.truthDir = store.truthDir
      delete entry.pendingRelay
    })
  }

  /**
   * GitHub #82 E-F16: note what the plugin is about to write, before it writes it: a relayd killed between the write and
   * its seal left the file one write ahead of the seal, which read back as tampering. Only a sealed chain needs it (an
   * unsealed one is sealed from disk at its next read).
   * @param {string} chainId - chain identity.
   * @param {'relay'|'features'} file - which sealed file.
   * @param {object} content - the content about to be written.
   */
  pend(chainId, file, content) {
    const entry = this.seals.get(chainId)
    if (entry === undefined || entry[file] === null) return
    this.seals.update(chainId, (next) => { next[file === 'relay' ? 'pendingRelay' : 'pendingFeatures'] = canonicalJson(content) })
  }

  /**
   * Seal a feature list the plugin just wrote, once the list is armed.
   * @param {string} chainId - chain identity.
   * @param {object} document - the normalized document written.
   */
  sealFeatures(chainId, document) {
    const entry = this.seals.get(chainId)
    if (entry === undefined || entry.features === null) return
    this.seals.update(chainId, (next) => {
      next.features = canonicalJson(document)
      delete next.pendingFeatures
    })
  }

  /**
   * Start sealing the feature list and the design documents.
   * @param {string} chainId - chain identity.
   * @param {object} store - chain store.
   * @returns {void}
   */
  arm(chainId, store) {
    const paths = store.paths(chainId)
    const features = store.readFeaturesUnguarded(chainId)
    const plan = readMaybe(paths.plan)
    const spec = readMaybe(paths.spec)
    this.seals.update(chainId, (entry) => {
      entry.features = features === undefined ? canonicalJson(null) : canonicalJson(features)
      // A document that does not exist yet is sealed as absent: writing it later moves the design too.
      entry.plan = plan === undefined ? ABSENT : canonicalText(plan)
      entry.spec = spec === undefined ? ABSENT : canonicalText(spec)
      entry.armedAt = new Date().toISOString()
    })
    this.docStats.delete(paths.plan)
    this.docStats.delete(paths.spec)
  }

  /**
   * Whether a chain's list and documents are sealed.
   * @param {string} chainId - chain identity.
   * @returns {boolean} true once armed.
   */
  armed(chainId) {
    const entry = this.seals.get(chainId)
    return entry !== undefined && entry.features !== null
  }

  /**
   * Compare a chain record read from disk with its seal.
   * A chain with no seal is sealed from disk here (first read after an upgrade).
   * @param {string} chainId - chain identity.
   * @param {object|undefined} disk - validated record from disk, or undefined when the file is missing or unreadable.
   * @param {object} store - chain store.
   * @param {{ unreadable?: boolean }} [state] - whether the file exists but could not be parsed.
   * @returns {object|undefined} the record to trust.
   */
  filterChain(chainId, disk, store, state = {}) {
    const entry = this.seals.get(chainId)
    // Review of 1.15.0 (P11): a seal found damaged (SealStore.recover) is told once, as tampering is: audited, goals paused.
    if (entry?.tamper?.sealDamaged !== undefined && entry.tamper.sealDamaged.announced !== true) {
      try {
        this.seals.update(chainId, (next) => { next.tamper = { ...next.tamper, sealDamaged: { ...next.tamper.sealDamaged, announced: true } } })
        this.hooks.onTamper?.(chainId, ['seal'], store)
      } catch {
        /* advisory: the tamper record already holds the chain */
      }
    }
    if (entry === undefined || entry.relay === null) {
      if (disk === undefined) return undefined
      this.sealChain(chainId, disk, store)
      const frozen = this.hooks.isFrozen?.(chainId) === true
      if (frozen) this.arm(chainId, store)
      try {
        this.hooks.onSealed?.(chainId, store, { migrated: true, features: frozen })
      } catch {
        /* advisory */
      }
      return disk
    }
    // A chain moved to the trash is gone from its directory on purpose; whatever shows up in its old
    // place meanwhile is not that chain (a restore clears `trashed` before it reads).
    if (entry.trashed === true) return undefined
    // Another store probing for this id, a copy of the chain directory, or a workspace that moved.
    if (entry.truthDir !== undefined && !sameDir(entry.truthDir, store.truthDir)) {
      // The chain still lives where it was sealed: whatever this store holds is not that chain.
      if (existsSync(join(entry.truthDir, chainId, 'relay.json'))) return undefined
      if (disk === undefined) return undefined
      // Moved: only an unchanged record may carry the seal along.
      if (canonicalJson(disk) !== entry.relay) {
        this.flag(chainId, ['relay.json'], store)
        return JSON.parse(entry.relay)
      }
      this.seals.update(chainId, (next) => { next.truthDir = store.truthDir })
    }
    const sealed = JSON.parse(entry.relay)
    // GitHub #44: a finished chain whose whole directory was removed (its worktree deleted) is gone, not changed: no
    // tamper, nothing written for it; it is read from its seal.
    if (disk === undefined && state.unreadable !== true && sealed.status === 'done' && !existsSync(join(store.truthDir, chainId))) return sealed
    // GitHub #82 E-F16: the write the plugin noted before it was killed, ahead of its seal: sealed now.
    if (disk !== undefined && state.unreadable !== true && typeof entry.pendingRelay === 'string' && canonicalJson(disk) === entry.pendingRelay && canonicalJson(disk) !== entry.relay) {
      this.sealChain(chainId, disk, store)
      this.checkDocuments(chainId, store, entry)
      return disk
    }
    if (disk === undefined || state.unreadable === true || canonicalJson(disk) !== entry.relay) {
      this.flag(chainId, ['relay.json'], store)
      this.checkDocuments(chainId, store, entry)
      return sealed
    }
    this.checkDocuments(chainId, store, entry)
    return disk
  }

  /**
   * Compare PLAN.md and SPEC.md with their seals, hashing only after a stat change.
   * @param {string} chainId - chain identity.
   * @param {object} store - chain store.
   * @param {object} entry - seal entry.
   */
  checkDocuments(chainId, store, entry) {
    if (entry.features === null) return
    const paths = store.paths(chainId)
    const changed = []
    const doneSeal = typeof entry.relay === 'string' && JSON.parse(entry.relay).status === 'done'
    for (const [name, path, sealed] of [['PLAN.md', paths.plan, entry.plan], ['SPEC.md', paths.spec, entry.spec]]) {
      if (sealed === null) continue
      let stamp = 'missing'
      // GitHub #63: a document missing from a finished chain is the directory going (a worktree removed, or written
      // anew by an older plugin), not a change; changed content still is one.
      if (doneSeal && !existsSync(path)) continue
      try {
        const stat = statSync(path)
        stamp = `${stat.mtimeMs}:${stat.size}`
      } catch {
        /* a deleted document is a change */
      }
      const key = `${path}`
      const previous = this.docStats.get(key)
      if (previous === stamp && !(entry.tamper?.files ?? []).includes(name)) continue
      this.docStats.set(key, stamp)
      const text = readMaybe(path)
      if (sealed === ABSENT ? text !== undefined : (text === undefined || canonicalText(text) !== sealed)) changed.push(name)
    }
    if (changed.length > 0) this.flag(chainId, changed, store)
  }

  /**
   * Compare a feature list read from disk with its seal.
   * @param {string} chainId - chain identity.
   * @param {object|undefined} disk - normalized document, or undefined when missing or unreadable.
   * @param {object} store - chain store.
   * @returns {object|undefined} the document to trust.
   */
  filterFeatures(chainId, disk, store) {
    const entry = this.seals.get(chainId)
    if (entry === undefined || entry.features === null || entry.trashed === true) return disk
    // A copy elsewhere is not the sealed chain; a moved chain is compared like any other read.
    if (entry.truthDir !== undefined && !sameDir(entry.truthDir, store.truthDir)) return undefined
    const sealed = JSON.parse(entry.features)
    // GitHub #44: so is the list of a finished chain whose whole directory is gone (see filterChain): read from its seal.
    if (disk === undefined && typeof entry.relay === 'string' && JSON.parse(entry.relay).status === 'done' && !existsSync(join(store.truthDir, chainId))) return sealed === null ? undefined : sealed
    // GitHub #63: and the list missing from a finished chain whose directory was written anew around it.
    if (disk === undefined && typeof entry.relay === 'string' && JSON.parse(entry.relay).status === 'done' && !existsSync(store.paths(chainId).features)) return sealed === null ? undefined : sealed
    // SB2: a list sealed before `sources` / `excludedSources` were kept had them stripped from its seal; a hand-written
    // copy of them on disk is that same list, not a change. Re-sealed as it is, so later edits of them are tampering.
    // Only for a seal that has neither key: the seal of a chain with a source baseline always carries them.
    if (disk !== undefined && sealed !== null && !/"(?:sources|excludedSources)"/.test(entry.features)) {
      const { excludedSources: _excluded, ...rest } = disk
      const stripped = { ...rest, features: (disk.features ?? []).map(({ sources: _sources, ...feature }) => feature) }
      if (canonicalJson(disk) !== entry.features && canonicalJson(stripped) === entry.features) {
        this.seals.update(chainId, (next) => { next.features = canonicalJson(disk) })
        return disk
      }
    }
    if (disk !== undefined && typeof entry.pendingFeatures === 'string' && canonicalJson(disk) === entry.pendingFeatures && canonicalJson(disk) !== entry.features) {
      this.sealFeatures(chainId, disk)
      return disk
    }
    if (disk === undefined || canonicalJson(disk) !== entry.features) {
      this.flag(chainId, ['features.json'], store)
      return sealed === null ? undefined : sealed
    }
    return disk
  }

  /**
   * What the panel shows for an unresolved tamper: each file's sealed and disk text, and how the
   * disk stands against the seal now. A record outlives the change that made it (a branch switch
   * that took the files away and put them back), so `state` says whether anything still differs.
   * @param {string} chainId - chain identity.
   * @param {object} store - chain store.
   * @returns {{ detectedAt: string, files: Array<{ file: string, sealed: string, disk: string|null, state: 'missing'|'changed'|'same' }> }|null} detail.
   */
  tamperDetail(chainId, store) {
    const entry = this.seals.get(chainId)
    const tamper = entry?.tamper ?? null
    if (tamper === null) return null
    const paths = store.paths(chainId)
    const pretty = text => (text === null ? '' : JSON.stringify(JSON.parse(text), null, 2))
    const stateOf = (disk, same) => {
      if (disk === null) return 'missing'
      try {
        return same() ? 'same' : 'changed'
      } catch {
        return 'changed'
      }
    }
    const files = tamper.files.map((file) => {
      if (file === 'relay.json') {
        const disk = readMaybe(paths.chain) ?? null
        return { file, sealed: pretty(entry.relay), disk, state: stateOf(disk, () => canonicalJson(JSON.parse(disk)) === entry.relay) }
      }
      if (file === 'features.json') {
        const disk = readMaybe(paths.features) ?? null
        return { file, sealed: pretty(entry.features), disk, state: stateOf(disk, () => canonicalJson(store.readFeaturesUnguarded(chainId)) === entry.features) }
      }
      const shown = text => (text === ABSENT || text === null ? '' : text)
      const sealed = file === 'PLAN.md' ? entry.plan : entry.spec
      const disk = readMaybe(file === 'PLAN.md' ? paths.plan : paths.spec) ?? null
      const state = sealed === ABSENT ? (disk === null ? 'same' : 'changed') : stateOf(disk, () => canonicalText(disk) === sealed)
      return { file, sealed: shown(sealed), disk, state }
    })
    return { detectedAt: tamper.detectedAt, files, ...(tamper.sealDamaged !== undefined ? { sealDamaged: tamper.sealDamaged } : {}) }
  }

  /**
   * Put the sealed copies back on disk and clear the tamper record.
   * @param {string} chainId - chain identity.
   * @param {object} store - chain store.
   * @returns {Array<string>} restored files.
   */
  restore(chainId, store) {
    const entry = this.seals.get(chainId)
    const tamper = entry?.tamper ?? null
    if (tamper === null) return []
    const paths = store.paths(chainId)
    for (const file of tamper.files) {
      if (file === 'relay.json') store.writeRaw(paths.chain, `${JSON.stringify(JSON.parse(entry.relay), null, 2)}\n`)
      else if (file === 'features.json') store.writeRaw(paths.features, `${JSON.stringify(JSON.parse(entry.features), null, 2)}\n`)
      else if (file === 'PLAN.md' || file === 'SPEC.md') {
        const target = file === 'PLAN.md' ? paths.plan : paths.spec
        const sealedText = file === 'PLAN.md' ? entry.plan : entry.spec
        if (sealedText === ABSENT) { this.assertHere(chainId); rmSync(target, { force: true }) }
        else store.writeRaw(target, `${sealedText}\n`)
      }
    }
    this.seals.update(chainId, (next) => { next.tamper = null })
    this.docStats.clear()
    return tamper.files
  }

  /**
   * Accept the files on disk as the new sealed state and clear the tamper record.
   * The caller validates the disk content first; this only re-seals it.
   * @param {string} chainId - chain identity.
   * @param {{ relay?: object, features?: object, plan?: string, spec?: string }} accepted - validated disk content.
   * @returns {Array<string>} adopted files.
   */
  adopt(chainId, accepted) {
    const entry = this.seals.get(chainId)
    const tamper = entry?.tamper ?? null
    if (tamper === null) return []
    this.seals.update(chainId, (next) => {
      if (accepted.relay !== undefined) next.relay = canonicalJson(accepted.relay)
      if (accepted.features !== undefined) next.features = canonicalJson(accepted.features)
      if (accepted.plan !== undefined) next.plan = canonicalText(accepted.plan)
      if (accepted.spec !== undefined) next.spec = canonicalText(accepted.spec)
      next.tamper = null
    })
    this.docStats.clear()
    return tamper.files
  }

  /** Mark a chain as moved to (or back from) the trash. */
  setTrashed(chainId, trashed) {
    if (this.seals.get(chainId) === undefined) return
    this.seals.update(chainId, (entry) => { entry.trashed = trashed === true })
  }

  /**
   * What a human approved for one chain: each command line and the uses of it they saw
   * (feature ids, plus `@full` for verifyFull). A new feature reusing an approved command
   * is a new use and needs its own approval.
   * @param {string} chainId - chain identity.
   * @returns {Map<string, Set<string>>} approved uses by command.
   */
  approvedCommands(chainId) {
    const stored = this.seals.get(chainId)?.approvedCommands ?? {}
    return new Map(Object.entries(stored).map(([command, keys]) => [command, new Set(keys)]))
  }

  /**
   * Review of 1.15.0 (M28): the shell each approved command was approved to run in.
   * @param {string} chainId - chain identity.
   * @returns {Record<string, 'pwsh'|'sh'>} shells by command.
   */
  commandShells(chainId) {
    const stored = this.seals.get(chainId)?.commandShells
    return stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
  }

  /**
   * P6: the script hashes each command was approved with.
   * @param {string} chainId - chain identity.
   * @returns {Record<string, Record<string, string>>} hashes by command and script path.
   */
  approvedScripts(chainId) {
    const stored = this.seals.get(chainId)?.approvedScripts
    return stored !== null && typeof stored === 'object' ? stored : {}
  }

  /**
   * Commands a human trusted for the rest of the chain: their script/test changes no longer ask for approval again.
   * @param {string} chainId - chain identity.
   * @returns {Record<string, boolean>} trusted flags by command.
   */
  trustedCommands(chainId) {
    const stored = this.seals.get(chainId)?.trustedCommands
    return stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}
  }

  /**
   * Record a human's approval of verification commands for the uses shown to them.
   * @param {string} chainId - chain identity.
   * @param {Array<{ command: string, uses: Array<string> }>} approvals - commands and their uses.
   */
  approveCommands(chainId, approvals) {
    // M28: the shell the command runs in now is sealed with its first approval, so it keeps running in it.
    const shell = this.hooks.shellOf?.(chainId)
    this.seals.update(chainId, (entry) => {
      for (const { command, uses, scripts, trusted } of approvals) {
        entry.approvedCommands[command] = [...new Set([...(entry.approvedCommands[command] ?? []), ...uses])]
        if (typeof shell === 'string' && entry.commandShells[command] === undefined) entry.commandShells[command] = shell
        if (scripts !== undefined) entry.approvedScripts[command] = scripts
        if (trusted === true) entry.trustedCommands[command] = true
      }
    })
  }
}
