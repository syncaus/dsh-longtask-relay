/**
 * claude-longtask-relay #129: a final run on a computer with room to spare: its commands run in the workspace and in copies of it at
 * the same time. Only what passes in a copy counts there; what fails in one runs again in the workspace, which decides.
 * Installed on RelayEngine.prototype by engine.js, so `this` is the engine.
 * Import lib/engine.js, never this module on its own: the two import each other, and engine.js must load first.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { volume } from './cluster-storage.js'
import { parseWorktreePathList } from './config.js'
import { holderLive } from './owner.js'
import { completeContentFingerprintAsync, completeContentMapAsync, contentMapAsync, fingerprintOf, isRunOutput, mapChanges, resolveVerify, scriptsDigest } from './verify.js'
import { createCheckCopy, removeCheckCopy, repositoryRoot, resetCheckCopy } from './worktree.js'

/** Final runs expected to be shorter than this make no copies: setting one up takes minutes. */
const WORTH_MS = 10 * 60_000
const COPIES_MAX = 4
/** Commands that failed in a copy and passed in the workspace, after which copies are given up: one may be a flaky test. */
const UNFIT_AFTER = 2
/** Disk a copy with its dependencies takes, at most in most projects. */
const COPY_GIB = 5
const INSTALL_MS = 15 * 60_000

const failing = run => run.exitCode !== 0 || run.timedOut === true

/**
 * In how many directories a final run goes on at once, the workspace counted.
 * @param {{ setting: number, machine: { cores: number, memoryGb: number }, freeGiB: number, commands: number, expectedMs: number }} input - finishCopies, the computer, and the run.
 * @returns {number} 1: in the workspace alone.
 */
export function directoriesFor({ setting, machine, freeGiB, commands, expectedMs }) {
  const byDisk = 1 + Math.max(0, Math.floor(freeGiB / COPY_GIB))
  if (setting > 0) return Math.max(1, Math.min(setting, byDisk, commands))
  if (expectedMs < WORTH_MS) return 1
  return Math.max(1, Math.min(COPIES_MAX, Math.floor(machine.cores / 4), Math.floor((machine.memoryGb - 4) / 6), byDisk, commands))
}

export const copyMethods = {
  /** The copies that exist, as noted by every DSH process on this DSH home: [{ cwd, path, owner }]. */
  notedCopies() {
    if (this.copiesPath === undefined || !existsSync(this.copiesPath)) return []
    try {
      const { copies } = JSON.parse(readFileSync(this.copiesPath, 'utf8'))
      // Only what createCheckCopy names so is ever removed by this note.
      return copies.filter(item => typeof item?.cwd === 'string' && typeof item.path === 'string' && /-relay-[\w-]{1,8}-check\d+$/.test(item.path))
    } catch {
      return []
    }
  },

  /** @private Change that note, under the host's cross-process file lock. Never rejects. */
  async noteCopies(change) {
    if (this.copiesPath === undefined) return
    try {
      mkdirSync(dirname(this.copiesPath), { recursive: true })
      await withFileLock(this.copiesPath, () => writeFileAtomic(this.copiesPath, `${JSON.stringify({ copies: change(this.notedCopies()) })}\n`, { mode: 0o600 }), { waitMs: 10_000 })
    } catch (error) {
      this.warn(`could not note the copies of a final run: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /** Remove a copy and its note; one that stays is tried again when the plugin loads. Never rejects. */
  async dropCopy(cwd, path) {
    try {
      await removeCheckCopy({ cwd, path })
      await this.noteCopies(copies => copies.filter(item => item.path !== path))
    } catch (error) {
      this.warn(`could not remove the copy ${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /** What a plugin that is gone left: removed one after the other, before a new copy is made. Another live DSH process keeps its own. */
  sweepCopies() {
    const left = this.notedCopies().filter(item => !holderLive(item.owner))
    this.copiesSwept = left.length === 0 ? Promise.resolve() : (async () => { for (const { cwd, path } of left) await this.dropCopy(cwd, path) })()
  },

  /** @private GiB a copy may take on the volume it goes to, less what the settings keep free there; 0 when it cannot be told. */
  async copySpace(cwd) {
    try {
      const { free } = await volume(this.config.worktreeRoot || dirname(await repositoryRoot(cwd)))
      return free / 2 ** 30 - Math.max(Number(this.config.finishMinFreeGiB ?? 0), Number(this.config.worktreeReserveGiB ?? 0))
    } catch {
      return 0
    }
  },

  /**
   * Run the commands of a final run, in the workspace alone or in copies of it too.
   * @param {{ chain: object, store: object, document: object }} gate - the finish gate.
   * @param {string[]} commands - command lines.
   * @param {{ progress: (step: object) => void, reuse: object, fingerprint: string|null, baseFingerprint?: string|null, clean: boolean }} run - as runCommands takes them; `fingerprint` is the complete content fingerprint the run is on (F01), `baseFingerprint` what a copy's tracked and untracked files are checked against, and `clean` whether it is all committed.
   * @returns {Promise<Map<string, object>>} run records by command.
   */
  async runFinalCommands(gate, commands, { progress, reuse, fingerprint, baseFingerprint = fingerprint, clean }) {
    const { chain, store, document } = gate
    const queue = [...new Set(commands)]
    // Under the head's sandbox (verifySandbox) only the workspace is writable: no copies, rather than a wider sandbox.
    const here = fingerprint === null || !clean || this.config.verifySandbox === true || this.config.finishCopies === 1 || this.copiesUnfit.has(chain.chainId)
    const directories = here ? 1 : directoriesFor({
      setting: this.config.finishCopies,
      machine: this.gate.machine,
      freeGiB: await this.copySpace(chain.cwd),
      commands: queue.length,
      expectedMs: queue.reduce((sum, command) => sum + Math.max(0, ...document.features.filter(feature => resolveVerify(feature, document) === command).map(feature => feature.verification?.durationMs ?? 0)), 0),
    })
    if (directories < 2) return this.runCommands(chain, commands, chain.cwd, progress, reuse, { fresh: true })

    const total = queue.length
    const runs = new Map()
    /** What failed in a copy, for the workspace to run. @type {Map<string, object>} */
    const again = new Map()
    const ranIn = []
    let unfit = null
    let onlyHere = 0
    const next = own => (own && again.size > 0 ? [...again.keys()][0] : queue.shift())
    /** One directory's share: commands off the common queue until it is empty. */
    const share = async (cwd, own, itsReuse, settled = async () => true) => {
      let count = 0
      for (let command = next(own); command !== undefined && !this.unloaded; command = own || unfit === null ? next(own) : undefined) {
        const inCopy = again.get(command)
        again.delete(command)
        // A script in the truth directory is not part of the fingerprint: the copy may hold another one, never approved,
        // whose pass says nothing of the workspace's.
        if (!own && scriptsDigest(command, cwd) !== scriptsDigest(command, chain.cwd)) {
          again.set(command, undefined)
          continue
        }
        progress({ done: runs.size, total, command, directories })
        // F04: a copy's results are not put into the verify result cache: its temporary path never matches the workspace
        // again once the copy is removed, so such entries only took main cache slots from real passes.
        const run = (await this.runCommands(chain, [command], cwd, undefined, itsReuse, { fresh: true, once: !own, approvedIn: chain.cwd, ...(own ? {} : { noCache: true }) })).get(command)
        if (this.unloaded) break
        count += 1
        if (!own) {
          // A pass counts for the code of the workspace alone: one that changed the copy's code is judged there.
          const good = await settled()
          if (failing(run) || !good) {
            again.set(command, run)
            continue
          }
          reuse.onDone(command, run)
        }
        // Passed in the workspace and not in the copy: the copy lacks something git does not carry, or the two are in
        // each other's way.
        if (inCopy !== undefined && failing(inCopy) && !failing(run) && ++onlyHere >= UNFIT_AFTER) unfit ??= `${onlyHere} commands failed there and passed in the workspace, last: ${command.slice(0, 200)}`
        runs.set(command, { ...run, ...(own ? {} : { inCopy: true }), ...(inCopy === undefined || !failing(inCopy) ? {} : { failedInCopy: this.firstTryOf(chain, inCopy) }) })
      }
      ranIn.push(count)
    }
    /** The copies that take part; one still being set up when the workspace runs out of commands is not waited for. */
    const joined = []
    let over = false
    const wanted = () => !over && !this.unloaded && queue.length > 0
    // No human approved an install command: where commands wait for an approval, only copies a human asked for run one.
    const mayInstall = this.config.requireCommandApproval !== true || this.config.finishCopies >= 2
    const install = (command, cwd) => {
      if (!mayInstall) throw new Error(`it needs "${command}", which no human approved; finishCopies set to 2 or more allows it`)
      return this.runCommand(command, { cwd, timeoutMs: INSTALL_MS })
    }
    const copy = async (number) => {
      let path = null
      try {
        await this.copiesSwept
        const made = await createCheckCopy({
          cwd: chain.cwd, chainId: chain.chainId, number, wanted, install,
          worktreeRoot: this.config.worktreeRoot,
          symlinkDirectories: parseWorktreePathList(this.config.worktreeSymlinkDirectories),
          noted: async (at) => { path = at; await this.noteCopies(copies => [...copies.filter(item => item.path !== at), { cwd: chain.cwd, path: at, owner: { pid: process.pid, instance: this.claims.instance } }]) },
        })
        if (made === null) return
        const truth = resolve(made.cwd, relative(chain.cwd, store.truthDir))
        // F01: copies fingerprint the same complete content as the final run (ignored files by metadata included, run
        // outputs left out), against the copy's own start, since a copy lacks the workspace's ignored files it was not
        // given; its tracked and untracked files must be the workspace's.
        const print = async () => completeContentFingerprintAsync(made.cwd, truth)
        const itsReuse = { fingerprint: print }
        const start = await completeContentMapAsync(made.cwd, truth)
        const startPrint = fingerprintOf(start)
        if (startPrint === null || fingerprintOf(await contentMapAsync(made.cwd, truth)) !== baseFingerprint) throw new Error('its files differ from the workspace')
        const settled = async () => {
          const now = await completeContentMapAsync(made.cwd, truth)
          const changes = start === null || now === null ? null : mapChanges(start, now)
          if (changes !== null && changes.length === 0) return true
          // Nor do the parts of a command that passed there count for the next one (runCommands skips what passed on the same code).
          itsReuse.passed?.clear()
          if (!(await resetCheckCopy(made.path)) || await print() !== startPrint) throw new Error('a command changed it, and it could not be put back')
          return changes !== null && changes.every(isRunOutput)
        }
        if (!wanted()) return
        const part = share(made.cwd, false, itsReuse, settled)
        joined.push(part)
        await part
      } catch (error) {
        if (!over) unfit ??= error instanceof Error ? error.message : String(error)
      } finally {
        if (path !== null) void this.dropCopy(chain.cwd, path)
      }
    }
    // The workspace starts at once; a copy joins when it is set up.
    const own = share(chain.cwd, true, reuse)
    for (let i = 1; i < directories; i += 1) void copy(this.copyNumber += 1)
    try {
      await own
    } finally {
      over = true
      await Promise.allSettled(joined)
    }
    // What failed in a copy after the workspace had run out of commands, and what a copy took and never answered.
    queue.push(...new Set(commands.filter(command => !runs.has(command) && !again.has(command))))
    await share(chain.cwd, true, reuse)
    if (this.unloaded) return runs
    if (unfit !== null) this.copiesUnfit.add(chain.chainId)
    this.record(store, chain.chainId, { kind: 'verify.copies', actor: 'system', detail: { directories, commands: ranIn, ...(unfit === null ? {} : { unfit }) } })
    return runs
  },
}
