/**
 * GitHub #127 1 and 2: the check after a merge. A group's features passed on its branch; merged, their verify commands run
 * again in the workspace, with those of the features the merge may have broken. It used to hold the chain until it was
 * over (69 to 122 minutes on one chain): no worker opened and no head was handed off meanwhile. Now it is a round of its
 * own beside the chain, one command per turn of the verify queue, and what is left of it stands on the chain record:
 *
 *   mergeCheck: {
 *     groups:    [{ id, features, at, others, upkeep, left? }],   left: the feature ids still to judge (set as it begins)
 *     lockfiles: [{ file, at, marked }],                          lock files the merges changed; marked: an install leaves a mark
 *     done, total,                                                commands
 *     failed: [...], held: [...], unjudged: [...], skipped: [...], what the round found, told and acted on at its end;
 *                                                                 each item names its groupId; skipped waits for an approval
 *     told,                                                       the head that was told what the check waits for
 *   }
 *
 * so a handoff or a restart of DSH loses nothing. Only a finish waits for it, and the clean-up of the merged worktrees.
 * Installed on RelayEngine.prototype by engine.js, so `this` is the engine.
 * Import lib/engine.js, never this module on its own: the two import each other, and engine.js must load first.
 */
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { clipTail, releaseIfOwnerGone, runSummary } from './engine.js'
import { contentMapAsync, contentMarkAsync, fingerprintOf, isDeliveredCode, preconditionFailed, preconditionReasons, resolveVerify, uncommittedFilesAsync } from './verify.js'
import { fastForwardGroup } from './delivery.js'
import { headCommit } from './worktree.js'

/** GitHub #79: lockfiles whose change means the workspace's dependencies must be installed again. */
export const LOCKFILES = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum', 'Gemfile.lock', 'composer.lock'])
/** What an install writes at its end, beside each lock file. A lock file not listed here has nothing to read it by. */
const INSTALL_MARKS = {
  'package-lock.json': ['node_modules/.package-lock.json'],
  'npm-shrinkwrap.json': ['node_modules/.package-lock.json'],
  'pnpm-lock.yaml': ['node_modules/.modules.yaml', 'node_modules/.pnpm/lock.yaml'],
  'yarn.lock': ['node_modules/.yarn-integrity', 'node_modules/.yarn-state.yml', '.yarn/install-state.gz'],
}
const nameOf = path => String(path).split(/[\\/]/).pop()
/**
 * Whether the plugin can tell that this lock file's dependencies were installed: its kind of install leaves a mark, and
 * its folder has had one. Where nobody installs (a fixture's, an example's) it would be waited for in vain.
 */
export const saysInstalled = file => Object.hasOwn(INSTALL_MARKS, nameOf(file))
  && ['node_modules', ...INSTALL_MARKS[nameOf(file)]].some(name => changedAt(join(dirname(file), name)) !== null)
const changedAt = (path) => { try { return statSync(path).mtimeMs } catch { return null } }
/** Whether the dependencies were installed since the merge brought this lock file in (a merge by hand is noticed later: the file's own time). */
function installed({ file, at }) {
  if (changedAt(file) === null) return true // deleted since: nothing to install
  const since = Math.min(changedAt(file), Date.parse(at))
  return INSTALL_MARKS[nameOf(file)].some(mark => (changedAt(join(dirname(file), mark)) ?? -1) >= since)
}

/** The names a run's output says it could not find. A path (`./x`, `C:\x`, `@/x`) is the project's own file, not a package. */
const NOT_FOUND = /(?:Cannot find (?:module|package)|Failed to resolve import|Can't resolve|No module named)\s+['"]([^'"]+)['"]/g
const isPackage = name => !/^(?:[./~#]|@\/|[a-z]:|\\|file:|node:)/i.test(name)
/** Whether a failed run names a package that is not there. */
export function lacksPackage(output) {
  const names = [...String(output ?? '').matchAll(NOT_FOUND)].map(match => match[1])
  return names.length > 0 && names.every(isPackage)
}

const LISTED = 10
const listed = (items) => { const all = [...new Set(items)]; return `${all.slice(0, LISTED).join(', ')}${all.length > LISTED ? ` and ${all.length - LISTED} more` : ''}` }
const ended = item => (item.timedOut ? 'timed out' : `exited ${item.exitCode ?? 'none'}`)
const failureLine = item => `- ${item.id}: ${item.command} ${ended(item)}${item.run?.outputFile ? ` (whole output: ${item.run.outputFile})` : ''}${item.outputTail ? `\n${item.outputTail}` : ''}`
/** What a verdict keeps of a run until the end of the round. */
const keptRun = ({ outputLog: _, ...run }) => run

/** The feature ids a check retried; older records kept them as plain strings. */
const retriedIds = check => new Set((check.retried ?? []).map(entry => (typeof entry === 'string' ? entry : entry?.id)).filter(id => typeof id === 'string'))

/**
 * F-07: the group a check item belongs to: the id recorded on it when that group is still on the check, else the
 * group that owns the feature, else the first group.
 */
function ownerGroupId(groups, id, recorded) {
  if (typeof recorded === 'string' && groups.some(group => group.id === recorded)) return recorded
  return (groups.find(group => (group.features ?? []).includes(id)) ?? groups[0])?.id
}

/** F-07: the group whose pending `left` list holds `id`, preferring the group that owns the feature. */
function pendingGroupId(groups, id) {
  const holding = groups.filter(group => group.left?.includes(id))
  return (holding.find(group => (group.features ?? []).includes(id)) ?? holding[0]
    ?? groups.find(group => (group.features ?? []).includes(id)) ?? groups[0])?.id
}

export const mergeCheckMethods = {
  /**
   * Put a merged group on the chain's check; runMergeCheck runs it.
   * @param {import('./chain-store.js').ChainStore} store - the chain's store.
   * @param {string} chainId - chain identity.
   * @param {{ id: string, features: Array<string> }} group - the merged group.
   * @param {{ others?: boolean, upkeep?: boolean, lockfiles?: Array<string> }} [options] - others: also the passing features
   *   outside the group whose files changed since their verify ran (codex-relay #8); upkeep: run the upkeep commands once
   *   it is over (#116 9.3); lockfiles: absolute paths of the lock files the merge changed.
   */
  queueMergeCheck(store, chainId, group, { others = false, upkeep = false, lockfiles = [] } = {}) {
    const at = new Date().toISOString()
    store.update(chainId, (record) => {
      const check = record.mergeCheck ?? { groups: [], lockfiles: [], done: 0, total: 0, failed: [], held: [], unjudged: [], skipped: [] }
      const files = lockfiles.map(file => ({ file, at, marked: saysInstalled(file) }))
      record.mergeCheck = {
        ...check,
        groups: [...check.groups.filter(item => item.id !== group.id), { id: group.id, features: [...group.features], at, others, upkeep }],
        lockfiles: [...check.lockfiles.filter(old => !files.some(item => item.file === old.file)), ...files],
        ...(files.length > 0 ? { told: null } : {}),
      }
    })
    this.statusCache = null
  },

  /**
   * DSH #6 S3: the uncommitted code a verdict may be about: not what lay there before the chain began and is as it was,
   * not what the head said stays uncommitted (keepUncommitted) while it is as it was then, and not what the commands of
   * this check write themselves.
   * @returns {Promise<Array<string>>} the files, relative to the workspace.
   */
  async looseWork(chain, store) {
    const now = store.readChain(chain.chainId) ?? chain
    const wrote = new Set(now.mergeCheck?.wrote ?? [])
    const files = ((await uncommittedFilesAsync(chain.cwd, store.truthDir)) ?? []).filter(file => isDeliveredCode(file) && !wrote.has(file))
    const known = [now.looseAtStart ?? {}, now.keptLoose ?? {}]
    const same = await Promise.all(files.map(async (file) => {
      if (known.every(marks => marks[file] === undefined)) return false
      const mark = await contentMarkAsync(join(chain.cwd, file))
      return known.some(marks => marks[file] === mark)
    }))
    return files.filter((_, at) => !same[at])
  },

  /**
   * DSH #6 S3: a finish that says why files stay uncommitted settles that for the check after a merge too: what it held
   * over them is run again, and judged with them there.
   * @returns {Promise<boolean>} whether held verdicts were put back.
   */
  async keepUncommitted(chain, store, reason, actor) {
    if ((chain.mergeCheck?.held ?? []).length === 0) return false
    const files = await this.looseWork(chain, store)
    if (files.length === 0) return false
    const marks = Object.fromEntries(await Promise.all(files.map(async file => [file, await contentMarkAsync(join(chain.cwd, file))])))
    store.update(chain.chainId, (record) => { record.keptLoose = { ...record.keptLoose, ...marks } })
    this.record(store, chain.chainId, { kind: 'chain.uncommitted-delivery', actor, detail: { files: files.slice(0, 50), count: files.length, reason: String(reason).trim().slice(0, 500), after: 'merge' } })
    this.retryHeld(store, chain.chainId)
    return true
  },

  /** Every held verdict back into its own group (F-07), to be run again. */
  retryHeld(store, chainId) {
    store.update(chainId, (record) => {
      if (record.mergeCheck == null) return
      const current = record.mergeCheck
      const all = current.groups
      const again = (current.held ?? []).map(item => ({ id: item.id, groupId: ownerGroupId(all, item.id, item.groupId), loose: item.loose ?? item.files ?? [], ...(item.meanwhile === true ? { meanwhile: true } : {}) }))
      const previous = (current.retried ?? []).map(entry => (typeof entry === 'string' ? { id: entry } : entry)).filter(entry => entry !== null && typeof entry?.id === 'string')
      const retried = [...previous.filter(old => !again.some(item => item.id === old.id)), ...again].map(item => ({ ...item, groupId: ownerGroupId(all, item.id, item.groupId) }))
      record.mergeCheck = {
        ...current,
        held: [],
        retried,
        told: null,
        groups: all.map(group => ({ ...group, left: [...new Set([...(group.left ?? []), ...again.filter(item => item.groupId === group.id).map(item => item.id)])] })),
      }
    })
    this.statusCache = null
  },

  /** Run the chain's check beside everything else; the head, idle once every feature passes, is told to finish after it. */
  startMergeCheck(chainId) {
    const round = this.runMergeCheck(chainId)
    const now = this.mergeChecks.get(chainId)
    if (now !== undefined) now.nudge = true
    void round.catch(error => this.warn(`the check after a merge in ${chainId} stopped: ${error instanceof Error ? error.message : String(error)}`))
  },

  /**
   * Run what is left of the chain's check, until it is over or waits for something (an install, a commit). One round per
   * chain: a call while it runs joins it.
   * @param {string} chainId - chain identity.
   * @returns {Promise<{ over: boolean, failed: Array<object>, skipped: Array<string>, unjudged: Array<string> }>} outcome.
   */
  runMergeCheck(chainId) {
    const running = this.mergeChecks.get(chainId)
    if (running !== undefined) return running.promise
    const round = { outcome: { over: false, failed: [], skipped: [], unjudged: [] }, command: null }
    this.mergeChecks.set(chainId, round)
    // Each step is one turn of the verify queue: the sessions' own checks and the next merge go in between.
    round.promise = (async () => {
      try {
        while (await this.runSerialized(chainId, () => this.mergeCheckStep(chainId, round)));
      } finally {
        if (this.mergeChecks.get(chainId) === round) this.mergeChecks.delete(chainId)
      }
      if (round.outcome.over) await this.mergeCheckOver(chainId, round)
      return round.outcome
    })()
    return round.promise
  },

  /**
   * One step of the check, in its turn of the verify queue: judge the features of one command, or end the round.
   * @returns {Promise<boolean>} whether there is another step.
   */
  async mergeCheckStep(chainId, round) {
    // Nothing is awaited between this and the return: a group put on the check from here on starts a round of its own.
    const stop = () => { this.mergeChecks.delete(chainId); return false }
    if (this.unloaded) return stop()
    this.assertChainWritable(chainId)
    const { chain, store } = this.findChain(chainId)
    if (chain.mergeCheck == null || !['active', 'paused'].includes(chain.status) || this.guard.tamperOf(chain.chainId) !== null) return stop()
    await this.planMergeCheck(chain, store)
    let check = store.readChain(chainId)?.mergeCheck
    if (check == null || this.unloaded) return stop()
    if (check.groups.some(group => group.left === undefined)) return true
    const document = store.readFeatures(chainId)
    const change = apply => store.update(chainId, (record) => { if (record.mergeCheck != null) apply(record.mergeCheck) })
    const { commands } = this.commandsOf(chainId, document, undefined)
    const wanted = id => document?.features.find(feature => feature.id === id && feature.passes === true)
    const commandOf = id => (!this.config.pluginVerify || wanted(id) === undefined ? '' : resolveVerify(wanted(id), document))
    const approvedCommand = command => commands.find(entry => entry.command === command)?.approved === true
    // DSH #6 M3: nothing to run and nothing to approve: one reopened since (its next pass judges it), one without a verify
    // command, and every one while the plugin does not verify.
    if (check.groups.some(group => group.left.some(id => commandOf(id) === ''))) {
      change((now) => { now.groups = now.groups.map(group => ({ ...group, left: group.left?.filter(id => commandOf(id) !== '') })) })
      return true
    }
    const waitsFor = check.lockfiles.filter(item => item.marked && !installed(item))
    if (waitsFor.length > 0 && check.groups.some(group => group.left.length > 0)) {
      this.tellMergeCheckWaits(store, chainId, 'relay_dependencies_changed', [
        `Chain ${chainId}: merging ${listed(check.groups.map(group => group.id))} changed ${listed(waitsFor.map(item => item.file))}, and the dependencies in the workspace are not installed since.`,
        'Install them there now (npm ci, pnpm install, ...). The check after the merge waits for it and goes on by itself; until then a "Cannot find module" is that, not the code.',
      ])
      return stop()
    }

    // The next command, with every feature it judges.
    // F-07: a feature skipped earlier for want of an approved command goes back into its own group once the command
    // is approved (or is dropped when it no longer passes), and is judged in this round.
    if ((check.skipped ?? []).length > 0) {
      const keep = []
      const again = []
      for (const item of check.skipped) {
        const command = commandOf(item.id)
        if (command === '') continue
        const groupId = ownerGroupId(check.groups, item.id, item.groupId)
        if (approvedCommand(command)) again.push({ id: item.id, groupId })
        else keep.push({ id: item.id, command, groupId })
      }
      if (again.length > 0 || keep.length !== check.skipped.length) {
        change((now) => {
          if (keep.length > 0) now.skipped = keep
          else delete now.skipped
          now.groups = now.groups.map(group => {
            const ids = again.filter(item => item.groupId === group.id).map(item => item.id)
            return ids.length === 0 ? group : { ...group, left: [...new Set([...(group.left ?? []), ...ids])] }
          })
        })
        check = store.readChain(chainId)?.mergeCheck
        if (check == null) return stop()
      }
    }
    const left = [...new Set(check.groups.flatMap(group => group.left ?? []))]
    // One without an approved command is judged by nobody yet.
    const skipped = left.filter(id => !approvedCommand(commandOf(id)))
    if (skipped.length > 0) {
      const own = new Set(check.groups.flatMap(group => group.features))
      this.askScriptApproval(chainId, commands.filter(entry => entry.approved !== true && skipped.some(id => own.has(id) && commandOf(id) === entry.command)))
      round.outcome.skipped.push(...skipped)
      const items = skipped.map(id => ({ id, command: commandOf(id), groupId: pendingGroupId(check.groups, id) }))
      change((now) => {
        // F-07: what waits for approval is kept on the record, so a restart or a finish gate still sees it.
        now.skipped = [...(now.skipped ?? []).filter(old => !skipped.includes(old.id)), ...items]
        now.groups = now.groups.map(group => ({ ...group, left: group.left.filter(id => !skipped.includes(id)) }))
      })
      return true
    }
    if (left.length === 0) return this.endMergeCheck(chain, store, round, stop)

    const command = commandOf(left[0])
    const ids = left.filter(id => commandOf(id) === command)
    const count = new Set(left.map(commandOf)).size
    change((now) => { now.total = now.done + count })
    round.command = command
    this.statusCache = null
    const retried = retriedIds(check)
    const groupOf = id => pendingGroupId(check.groups, id)
    const before = await this.looseWork(chain, store)
    const run = await this.runMergeCommand(chain, store, round, command)
    const after = await this.looseWork(chain, store)
    // The Host stopped or the plugin reloads, and the command with it: no verdict; the next plugin runs it again.
    if (this.unloaded) return stop()
    round.command = null
    const file = run.exitCode === 0 ? null : this.keepFailedOutput(store, chainId, run)
    if (file !== null) run.outputFile = file
    const now = store.readFeatures(chainId)
    const passed = []
    const verdicts = { failed: [], held: [], unjudged: [] }
    const judged = []
    // DSH #6 S3: a file that was there when a verdict of this command was held, was cleared away, and came again while the
    // command ran is the command's own. One nobody knows is as likely another session's, writing meanwhile.
    const known = new Set((check.retried ?? []).filter(item => ids.includes(item?.id)).flatMap(item => item.loose ?? []))
    const appeared = after.filter(name => !before.includes(name))
    const strange = appeared.filter(name => !known.has(name))
    // Held for that alone once: a command that leaves a file of another name each time it fails is judged the next time.
    const heldBefore = new Set((check.retried ?? []).filter(item => item?.meanwhile === true).map(item => item.id))
    let dirtyFingerprint
    const fingerprintNow = async () => {
      if (dirtyFingerprint === undefined) {
        try { dirtyFingerprint = fingerprintOf(await contentMapAsync(chain.cwd, store.truthDir)) } catch { dirtyFingerprint = null }
      }
      return dirtyFingerprint
    }
    for (const id of ids) {
      const feature = now?.features.find(entry => entry.id === id)
      // Given another command while this one ran: that one judges it, in a later step.
      if (feature?.passes === true && resolveVerify(feature, now) !== command) continue
      judged.push(id)
      if (feature?.passes !== true) continue
      const item = { id, command, exitCode: run.exitCode, timedOut: run.timedOut === true, outputTail: clipTail(run.outputTail), run: keptRun(run), groupId: groupOf(id) }
      // The sessions go on working meanwhile: a failure over half-done work is no verdict. Run again on a clean workspace,
      // only what lay there before it counts, and for a failure what appeared that is not known as the command's own.
      // F-07: a pass over a dirty workspace is no pass at the clean HEAD either: record the content fingerprint it
      // passed on and hold it with the others until the workspace is clean, then run it again there.
      const files = !retried.has(id) ? [...before, ...appeared] : run.exitCode === 0 || heldBefore.has(id) ? before : [...before, ...strange]
      const loose = files.slice(0, 200)
      const meanwhile = retried.has(id) && before.length === 0 ? { meanwhile: true } : {}
      if (run.exitCode === 0) {
        if (files.length === 0) passed.push({ id, verification: run })
        else verdicts.held.push({ ...item, files: files.slice(0, 20), loose, fingerprint: await fingerprintNow(), passedDirty: true })
        continue
      }
      // codex-relay #8: stopped at a precondition. #127: or for want of a package nothing says was installed.
      if (preconditionFailed(run)) verdicts.unjudged.push(item)
      else if (check.lockfiles.some(lock => !lock.marked) && lacksPackage(run.outputTail)) verdicts.unjudged.push({ ...item, missing: true })
      else if (files.length > 0) verdicts.held.push({ ...item, files: files.slice(0, 20), loose, ...meanwhile })
      else verdicts.failed.push(item)
    }
    if (passed.length > 0) store.patchFeatures(chainId, passed)
    change((record) => {
      record.groups = record.groups.map(group => ({ ...group, left: group.left?.filter(id => !judged.includes(id)) }))
      record.done += 1
      // DSH #6 S3: what a command run again leaves there is its own, and holds up neither it nor the ones after it.
      const wrote = appeared.filter(name => known.has(name))
      if (wrote.length > 0) record.wrote = [...new Set([...(record.wrote ?? []), ...wrote])]
      for (const [kind, items] of Object.entries(verdicts)) if (items.length > 0) record[kind] = [...(record[kind] ?? []).filter(old => !judged.includes(old.id)), ...items]
    })
    this.record(store, chainId, {
      kind: 'verify.ran',
      actor: 'host',
      detail: { features: ids, after: 'merge', group: check.groups.filter(group => group.left.some(id => ids.includes(id))).map(group => group.id).join(', '), runs: [runSummary(run)] },
    })
    this.statusCache = null
    return true
  },

  /** The features each newly merged group has judged, and a group that is not merged any more (its worker went on) let go. */
  async planMergeCheck(chain, store) {
    const unmerged = record => new Set((record.launchPlan?.results ?? []).filter(result => result.worktree !== undefined && result.merge?.status !== 'merged').map(result => result.id))
    if (chain.mergeCheck.groups.some(group => unmerged(chain).has(group.id))) {
      store.update(chain.chainId, (record) => {
        if (record.mergeCheck == null) return
        const check = record.mergeCheck
        const reopened = new Set(check.groups.filter(group => unmerged(record).has(group.id)).map(group => group.id))
        if (reopened.size === 0) return
        const removed = check.groups.filter(group => reopened.has(group.id))
        const kept = check.groups.filter(group => !reopened.has(group.id))
        // F-07: only what belongs to a reopened group is dropped; a held item of another group stays marked for its retry
        // even when an older record had put it in the reopened group's list.
        const belongs = (item) => {
          if (typeof item.groupId === 'string') return reopened.has(item.groupId)
          return removed.some(group => (group.features ?? []).includes(item.id)) && !kept.some(group => (group.features ?? []).includes(item.id))
        }
        const stay = items => (items ?? []).filter(item => !belongs(item))
        const retried = (check.retried ?? []).filter(item => !belongs(typeof item === 'string' ? { id: item } : item))
        record.mergeCheck = { ...check, failed: stay(check.failed), held: stay(check.held), unjudged: stay(check.unjudged), skipped: stay(check.skipped), retried, groups: kept }
        if ((record.mergeCheck.skipped ?? []).length === 0) delete record.mergeCheck.skipped
      })
    }
    for (const group of (store.readChain(chain.chainId) ?? chain).mergeCheck.groups.filter(item => item.left === undefined)) {
      const now = store.readChain(chain.chainId)
      const document = store.readFeatures(chain.chainId)
      const stale = group.others ? (await this.staleFeatures(now, document)) ?? [] : []
      // Stopped meanwhile: whoever comes after writes the record now, and a second hand in it would read as tampering.
      if (this.unloaded) return
      const also = stale.filter(item => item.why === 'changed').map(item => item.id)
      store.update(chain.chainId, (record) => {
        if (record.mergeCheck == null) return
        record.mergeCheck.groups = record.mergeCheck.groups.map(item => (item.id === group.id && item.at === group.at ? { ...item, left: [...new Set([...group.features, ...also])] } : item))
      })
    }
  },

  /**
   * Run one command of the check in the workspace. A part its commands share runs once while the code stays (review of
   * #99), and what passed is left for the final run, kept as finishVerified keeps it (completeWorkAsync).
   * @returns {Promise<object>} the run record.
   */
  async runMergeCommand(chain, store, round, command) {
    const codeOf = work => (work.base === null ? null : `${work.base} ${work.settings}`)
    round.reuse ??= { fingerprint: async () => codeOf(await this.completeWorkAsync(chain, store)) }
    const before = await this.completeWorkAsync(chain, store)
    const run = (await this.runCommands(chain, [command], chain.cwd, undefined, round.reuse, { fresh: true })).get(command)
    const after = await this.completeWorkAsync(chain, store)
    if (run.exitCode === 0 && after.fingerprint !== null && codeOf(after) === codeOf(before) && !this.unloaded) {
      const earlier = this.finalPassesOf(chain.chainId, store)
      const environment = this.verifyEnvironmentDigest(chain)
      // F-07/P9: an earlier record (a finish pass, say) goes on only when it is of this code and environment: its
      // clean/rewrote/parts are kept then, and a pass from another environment never is.
      const same = earlier?.fingerprint === before.fingerprint && earlier?.environment === environment
      this.keepFinalPasses(chain.chainId, store, {
        ...(same ? earlier : {}),
        fingerprint: same ? after.fingerprint : after.raw,
        ignoredPrint: after.ignoredPrint,
        environment,
        runs: new Map([...(same ? earlier.runs : []), [command, run]]),
        parts: [...new Set([...(same ? earlier.parts : []), ...(round.reuse.at === codeOf(after) ? round.reuse.passed ?? [] : [])])],
      })
    }
    return run
  },

  /**
   * Every feature was run: act on what failed, and end the check, unless failures over uncommitted work wait for a commit.
   * @returns {Promise<boolean>} whether there is another step.
   */
  async endMergeCheck(chain, store, round, stop) {
    const chainId = chain.chainId
    const open = await this.looseWork(chain, store)
    const check = store.readChain(chainId)?.mergeCheck
    if (check == null || this.unloaded) return stop()
    // One was merged meanwhile: it is judged first.
    if (check.groups.some(group => group.left === undefined || group.left.length > 0)) return true
    const { groups, failed, held, unjudged } = check
    const skipped = check.skipped ?? []
    const names = listed(groups.map(group => group.id))
    if (failed.length > 0 || unjudged.length > 0) {
      let commit = null
      try { commit = await headCommit(chain.cwd) } catch { /* the notice says HEAD then */ }
      const moved = await this.forwardGroups(chainId, store, groups, failed, commit)
      if (this.unloaded) return stop()
      const said = this.settleMergeFailures(chainId, store, names, groups, failed, { commit, moved })
      round.outcome.failed.push(...said)
      this.tellMergeUnjudged(chainId, store, names, unjudged)
      round.outcome.unjudged.push(...unjudged.map(item => item.id))
      store.update(chainId, (record) => { if (record.mergeCheck != null) record.mergeCheck = { ...record.mergeCheck, failed: [], unjudged: [] } })
      return true
    }
    if (held.length > 0) {
      if (open.length === 0) {
        this.retryHeld(store, chainId)
        return true
      }
      const dirtyPasses = held.filter(item => item.exitCode === 0)
      this.tellMergeCheckWaits(store, chainId, 'relay_merge_held', [
        dirtyPasses.length === 0
          ? `Chain ${chainId}: after merging ${names}, these failed their verify command while the workspace had uncommitted changes (${listed(open)}), so nothing says whether it was the merge or that work:`
          : `Chain ${chainId}: after merging ${names}, these ran while the workspace had uncommitted changes (${listed(open)}), so their result is not counted at HEAD yet:`,
        ...held.map(item => (item.exitCode === 0
          ? `- ${item.id}: ${item.command} exited 0 in the uncommitted workspace${typeof item.fingerprint === 'string' ? ` (content fingerprint ${item.fingerprint})` : ''}; it is run again once the workspace is clean`
          : failureLine(item))),
        'They stay passed for now. Commit those changes, or undo them, at your next clean boundary: the plugin runs these again by itself then. Only what is this chain\'s own: files that are to stay as they are (the user\'s, say) you leave alone, and call relay_finish with uncommitted: "<why>".',
      ])
      return stop()
    }
    if (skipped.length > 0) {
      // F-07: unapproved commands stay recorded for the finish gate; once approved, mergeCheckStep puts them back in their groups.
      round.outcome.over = true
      round.groups = groups
      round.waitingApproval = true
      this.statusCache = null
      return stop()
    }
    // Nothing was awaited since the record was read.
    round.outcome.over = true
    round.groups = groups
    store.update(chainId, (record) => { delete record.mergeCheck })
    this.statusCache = null
    return stop()
  },

  /**
   * The groups with a failure their worker still owns, whose worktree the host brought to the merged state: the sandbox keeps
   * the worker from `git merge` (review of 1.15.0, H04).
   * Done before anything is written, so a plugin that stops meanwhile leaves the failures to the next.
   * @returns {Promise<Set<string>>} the group ids.
   */
  async forwardGroups(chainId, store, groups, failed, commit) {
    const chain = store.readChain(chainId)
    const document = store.readFeatures(chainId)
    const moved = new Set()
    for (const group of commit === null ? [] : groups) {
      const result = chain.launchPlan?.results?.find(item => item.id === group.id)
      const owns = failed.some(item => group.features.includes(item.id) && document?.features.find(feature => feature.id === item.id)?.assignedSessionId === result?.sessionId)
      if (typeof result?.sessionId !== 'string' || !owns || typeof result.worktree?.path !== 'string' || chain.sessions.find(session => session.sessionId === result.sessionId)?.retiredAt != null) continue
      const done = await fastForwardGroup({ tree: result.worktree, commit }).then(() => true, (error) => {
        this.warn(`could not bring group ${group.id}'s branch up to ${commit}: ${error instanceof Error ? error.message : String(error)}`)
        return false
      })
      if (done) moved.add(group.id)
    }
    return moved
  },

  /**
   * Reopen the features the merged workspace no longer passes, and tell the head and the workers that still own one.
   * One reopened, passed again or given another command since it ran is left alone.
   * @returns {Array<object>} those that were reopened.
   */
  settleMergeFailures(chainId, store, names, groups, items, { commit, moved }) {
    const chain = store.readChain(chainId)
    const document = store.readFeatures(chainId)
    const failed = items.filter((item) => {
      const feature = document?.features.find(entry => entry.id === item.id)
      return feature?.passes === true && resolveVerify(feature, document) === item.command && !(Date.parse(feature.verification?.at) > Date.parse(item.run.at))
    })
    if (failed.length === 0) return []
    store.patchFeatures(chainId, failed.map(item => ({ id: item.id, passes: false, verification: item.run, ...releaseIfOwnerGone(chain, document.features.find(entry => entry.id === item.id)) })))
    for (const item of failed) this.record(store, chainId, { kind: 'feature.regressed', actor: 'system', detail: { id: item.id, command: item.command, exitCode: item.exitCode } })
    const action = `after merging ${names}, ${failed.map(item => item.id).join(', ')} no longer pass their verify command in the workspace and were reopened; fix the merged result.`
    // The head may have asked the human something meanwhile: its question keeps its place.
    const free = chain.blocker == null
    if (free) {
      this.recordBlocker(store, chainId, { kind: 'code', who: 'model', action })
      this.record(store, chainId, { kind: 'blocker.set', actor: 'host', detail: { kind: 'code', action } })
    }
    // GitHub #82 C1: the head is told; the blocker stops it being prompted to go on.
    this.tellSession(store, chainId, 'head', [
      '<relay_merge_regressed>',
      `Chain ${chainId}: ${action}`,
      ...failed.map(failureLine),
      `They are yours now unless their worker is still at work. Fix them in the workspace, pass them with relay_checkpoint${free ? ', then clear the blocker (blocker: null)' : ''}.`,
      '</relay_merge_regressed>',
    ])
    // GitHub #124 2.5: and the worker that still owns one: it goes on in its worktree, which lacks what the merge met.
    for (const group of groups) {
      const worker = chain.launchPlan?.results?.find(item => item.id === group.id)?.sessionId
      const its = failed.filter(item => group.features.includes(item.id) && document.features.find(feature => feature.id === item.id)?.assignedSessionId === worker)
      if (typeof worker !== 'string' || its.length === 0 || chain.sessions.find(session => session.sessionId === worker)?.retiredAt != null) continue
      this.tellSession(store, chainId, worker, [
        '<relay_merge_regressed>',
        `Chain ${chainId}: your group ${group.id} was merged, and in the merged workspace ${its.map(item => item.id).join(', ')} no longer pass their verify command:`,
        ...its.map(failureLine),
        moved.has(group.id)
          ? `They are still yours, and your worktree stays. The host brought your branch up to the merged workspace (${commit}). Fix them there and pass them again with relay_checkpoint: the host commits your changes to the branch, and they are merged after that.`
          : `They are still yours, and your worktree stays, but the host could not bring it up to the merged workspace (${commit ?? 'its HEAD'}), so they may still pass there. Fix them against that state (git show ${commit ?? 'HEAD'}:<file> prints a file of it) and pass them again with relay_checkpoint: the host commits your changes to the branch, and they are merged after that.`,
        '</relay_merge_regressed>',
      ])
    }
    this.statusCache = null
    return failed
  },

  /** codex-relay #8: the commands that judged nothing; their features stay passed, and the finish runs them again. */
  tellMergeUnjudged(chainId, store, names, unjudged) {
    if (unjudged.length === 0) return
    for (const item of unjudged) this.record(store, chainId, { kind: 'feature.precondition', actor: 'system', detail: { id: item.id, command: item.command, after: 'merge', ...(item.missing === true ? { missingPackage: true } : {}) } })
    const stopped = unjudged.filter(item => item.missing !== true)
    const missing = unjudged.filter(item => item.missing === true)
    this.tellSession(store, chainId, 'head', [
      '<relay_merge_unjudged>',
      ...(stopped.length === 0 ? [] : [`Chain ${chainId}: after merging ${names}, these verify commands stopped at a precondition (exit 75) or were not run, and judged nothing; the features stay passed:`, ...preconditionReasons(stopped).map(line => `- ${line}`)]),
      ...(missing.length === 0 ? [] : [`Chain ${chainId}: merging ${names} changed the dependencies, and these verify commands found a package missing, so they judged nothing; the features stay passed:`, ...missing.map(failureLine)]),
      'Restore each condition once (install, rebuild, check the file out again); do not rework the features for it. The finish runs the commands again.',
      '</relay_merge_unjudged>',
    ])
  },

  /** The round is over: the merged worktrees may go, and the upkeep commands run (a check that spans the repository is no feature's verify). */
  async mergeCheckOver(chainId, round) {
    if (this.unloaded) return
    if (round.waitingApproval === true) return
    const { chain, store } = this.findChain(chainId)
    const due = round.groups.filter(group => group.upkeep)
    if (due.length > 0) void this.runUpkeep(chainId, chain.currentSessionId, { after: `merging group ${listed(due.map(group => group.id))}` })
    if (chain.mode === 'cluster') await this.lookAfterGroups(chain, store)
    if (this.unloaded) return
    // F04: the nudge may judge a remembered verifyFull failure on the async work fingerprint; wait for it.
    if (round.nudge === true) await this.nudgeFinish(chainId, 'is over', 'the check after the merge')
    // Its goal was paused for the check (headWaitsFor).
    const head = store.readChain(chainId)?.currentSessionId
    if (typeof head === 'string') this.scheduleEvaluate(head, 0)
  },

  /** Tell the head what the check waits for, once per head. */
  tellMergeCheckWaits(store, chainId, tag, lines) {
    const chain = store.readChain(chainId)
    const key = `${chain.currentSessionId} ${tag}`
    if (chain.mergeCheck.told === key) return
    store.update(chainId, (record) => { if (record.mergeCheck != null) record.mergeCheck.told = key })
    this.tellSession(store, chainId, 'head', [`<${tag}>`, ...lines, `</${tag}>`])
  },

  /**
   * F-07: put a check that waited for approvals back to work once its commands are approved. A round of the same
   * chain that is still finishing is looked at again shortly (unref'd, bounded, stops when the plugin unloads).
   * @param {string} chainId - chain identity.
   * @param {number} [tries] - attempts spent waiting for a finishing round.
   * @returns {void}
   */
  kickApprovedMergeCheck(chainId, tries = 0) {
    if (this.unloaded) return
    let chain
    try { chain = this.findChain(chainId).chain } catch { return }
    const skipped = chain.mergeCheck?.skipped ?? []
    if (skipped.length === 0) return
    const approved = this.mergeCheckSkippedApproved(chainId, skipped)
    if (!approved) return
    if (this.mergeChecks.has(chainId)) {
      if (tries < 200) setTimeout(() => this.kickApprovedMergeCheck(chainId, tries + 1), 25).unref?.()
      return
    }
    this.startMergeCheck(chainId)
  },

  /**
   * L3: the one predicate for whether a skipped merge-check item has an approved command now, using commandsOf (the
   * same source mergeCheckStep uses, including its script-change handling).
   * @param {string} chainId - chain identity.
   * @param {Array<{id: string, command?: string}>} skipped - persisted skipped items.
   * @returns {boolean} whether any item can be put back and run now.
   */
  mergeCheckSkippedApproved(chainId, skipped) {
    try {
      const found = this.findChain(chainId)
      const document = found.store.readFeatures(chainId)
      const { commands } = this.commandsOf(chainId, document, undefined)
      const wanted = id => document?.features.find(feature => feature.id === id && feature.passes === true)
      const commandOf = id => (wanted(id) === undefined ? '' : resolveVerify(wanted(id), document))
      return skipped.some(item => wanted(item.id) !== undefined && commands.find(entry => entry.command === commandOf(item.id))?.approved === true)
    } catch {
      return true
    }
  },

  /** Queue a message for the head or a worker; one that cannot be told now hears it when it is next idle. */
  tellSession(store, chainId, to, lines) {
    const text = lines.join('\n')
    try {
      if (!this.notifyAgent(this.ctx.get('agents')?.get(to === 'head' ? store.readChain(chainId)?.currentSessionId : to), text)) throw new Error('it is not loaded')
    } catch (error) {
      this.warn(`could not tell ${to} of ${chainId} about the check after a merge yet: ${error instanceof Error ? error.message : String(error)}`)
      this.keepUntold(store, chainId, to, text)
    }
  },

  /**
   * How far the chain's check has got, for the status, the pane and a finish that waits for it; null without one.
   * @returns {{ groups: Array<string>, done: number, total: number, command: string|null, waiting: 'dependencies'|'uncommitted'|'approval'|null, files?: Array<string>, features?: Array<string>, commands?: Array<string> }|null} the state.
   */
  mergeCheckView(chain) {
    const check = chain.mergeCheck
    if (check == null || chain.status === 'done') return null
    const waitsFor = check.lockfiles.filter(item => item.marked && !installed(item))
    const running = this.mergeChecks.get(chain.chainId)?.command ?? null
    const skipped = check.skipped ?? []
    const held = check.held.length > 0 && check.groups.every(group => group.left?.length === 0)
    const waiting = running !== null ? null : skipped.length > 0 && !held && check.groups.every(group => group.left?.length === 0) ? 'approval' : waitsFor.length > 0 && !held ? 'dependencies' : held ? 'uncommitted' : null
    return {
      groups: check.groups.map(group => group.id),
      done: check.done,
      total: check.total,
      command: running,
      waiting,
      ...(waiting === 'dependencies' ? { files: waitsFor.map(item => item.file) } : {}),
      ...(waiting === 'uncommitted' ? { files: [...new Set(check.held.flatMap(item => item.files))], features: check.held.map(item => item.id) } : {}),
      ...(waiting === 'approval' ? { features: skipped.map(item => item.id), commands: [...new Set(skipped.map(item => item.command).filter(command => typeof command === 'string'))] } : {}),
    }
  },

  /** Why a finish waits for the check, or undefined. */
  mergeCheckBlocker(chain) {
    const view = this.mergeCheckView(chain)
    if (view === null) return undefined
    const names = listed(view.groups)
    if (view.waiting === 'approval') {
      // F-07: the commands are approved now: the check runs again by itself (a round already running is joined).
      const approved = this.mergeCheckSkippedApproved(chain.chainId, chain.mergeCheck.skipped ?? [])
      if (approved) queueMicrotask(() => this.kickApprovedMergeCheck(chain.chainId))
    }
    const message = view.waiting === 'dependencies'
      ? `the check after merging ${names} waits for the dependencies the merge changed: install them in the workspace (${listed(view.files)}), then call relay_finish again.`
      : view.waiting === 'uncommitted'
        ? `after merging ${names}, ${listed(view.features)} could not be confirmed while the workspace had uncommitted changes (${listed(view.files)}): commit or undo them, the plugin then runs ${view.features.length === 1 ? 'it' : 'them'} again. If they are to stay as they are (they are the user\'s, say), leave them alone and call relay_finish with uncommitted: "<why>".`
        : view.waiting === 'approval'
          ? `the check after merging ${names} skipped ${listed(view.features)}: their verify commands are not approved yet (${listed(view.commands ?? [])}). Approve them in the relay panel; the plugin then puts them back on the check and runs them again by itself.`
        : `the check after merging ${names} is still running: ${view.done} of ${view.total} commands done${view.command === null ? '' : ` (now: ${view.command.slice(0, 200)})`}. You are told when it is over; do not poll.`
    return { kind: 'merge-check', message, items: [view] }
  },
}
