/**
 * OPT27: RelayEngine methods for delegation, cluster planning and launch, worktree groups and their merge, and the workers' goals.
 * Moved out of engine.js unchanged; engine.js installs them on RelayEngine.prototype, so `this` is the engine.
 * Import lib/engine.js, never this module on its own: the two import each other, and engine.js must load first.
 */
import { commitGroupWork,fastForwardGroup,deliverCandidate,replayCandidate,checkNewCheckout } from './delivery.js'
import { diskGuard,clusterDisks,storagePlan } from './cluster-storage.js'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { RELAY_CODES, RelayError } from './chain-store.js'
import { parseWorktreePathList } from './config.js'

// #116 6.5: a worker's question goes to the human, never to the head. P45: the one list, DSH's own tool names.
import { HUMAN_ONLY_TOOLS } from './head-approval.js'
import { exclusionIssues, mappingIssues, SOURCE_CODES } from './sources.js'
import { dependencyProblems, dependencyProblemsMessage, wayBack } from './dependencies.js'
import { unwalkedPages, unwalkedPagesMessage } from './journeys.js'
import { contentMapAsync, fingerprintOf, isDeliveredCode, preconditionFailed, preconditionReasons, resolveVerify, touchesPrefixes } from './verify.js'
import { branchCommitCount, branchContentIn, branchInHead, branchTip, cleanupGroupWorktree, committedBetween, differsBetween, headCommit, mergeTreeConflicts, remoteHoldingBranch, createGroupWorktree, dirtyMessage, mergeGroupBranch, removeGroupWorktree, workspaceChangesInTheWay, worktreeBranch, worktreeIsDirty, worktreeSetup, trackedChanges, freeBytes } from './worktree.js'
import { renderGroupsMergedNotice, renderGroupsNotMergedNotice, renderQueuedDelegationNotice, renderClusterGroupFailedNotice, renderClusterGroupOpenedNotice, renderGroupWaitsCleanNotice, renderClusterLaunchedNotice, renderDelegationPrompt, renderEarlyConflictNotice, renderWorkerContinuePrompt, renderWorkerReportNotice, GOAL_KEEP_RULE } from './prompts.js'
import { clipTail, runSummary, relayMessage, clusterConflicts, MERGE_CONFLICT_PREFIX, GOAL_BLOCKER_PREFIX, CONTINUE_LIMIT_BLOCKER_PREFIX, MERGE_WAIT_MS, releaseIfOwnerGone, isSlotRefusal, CONTINUE_BACKOFF_MINUTES, WORKER_ROUND_EXTENSIONS, tooLargeFeatures, tooLargeMessage } from './engine.js'
import { sessionTitle } from './labels.js'

/** #116 8.8: a cleaned-up group whose kept branch was said to have commits the workspace lacks. */
const aheadSaid = result => result.merge.cleaned === true && result.merge.branchKept === true && result.merge.branchAhead > 0 && result.merge.branchGone !== true

/** GitHub #79: lockfiles whose change means the workspace's dependencies must be installed again. */
const LOCKFILES = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum', 'Gemfile.lock', 'composer.lock'])
/** GitHub #85/#86: a launch group whose wait no checkpoint ends (a session place, a commit, a reopen), so a timer tries it again. */
/** GitHub #97: the features one worker is given at most, before a worker of the chain has run out of context. */
const DELEGATION_SIZE = 5
const retriesByItself = result => result?.waiting === true && (result.waitsForSpace === true || result.waitsForSlot === true || result.waitsForClean === true || result.reopened === true)

/** EFF2: a workerMcp a head passes is relay or all, or left out. */
function checkWorkerMcp(value) {
  if (value !== undefined && value !== 'relay' && value !== 'all') throw new RelayError(RELAY_CODES.invalid, 'workerMcp must be relay or all')
}

export const clusterMethods = {
  /**
   * OPT8: try the merges a cluster ends with — every unmerged worktree group's branch against the workspace HEAD and
   * against each other — with git merge-tree, which touches no worktree. A conflict that is new or changed is
   * recorded, kept on the chain for the panel, and told to the chain's current session while the groups can still
   * agree; one that went away is dropped. Never throws.
   * @param {string} chainId - chain identity.
   * @returns {Promise<void>}
   */
  probeClusterConflicts(chainId) {
    const next = (this.conflictProbes.get(chainId) ?? Promise.resolve()).then(() => this.probeClusterConflictsNow(chainId))
    this.conflictProbes.set(chainId, next)
    void next.then(() => { if (this.conflictProbes.get(chainId) === next) this.conflictProbes.delete(chainId) })
    return next
  },

  /** @private OPT8: one probe; never throws. */
  async probeClusterConflictsNow(chainId) {
    try {
      const { chain, store } = this.findChain(chainId)
      const open = (chain.launchPlan?.results ?? []).filter(result => result.launched === true && typeof result.worktree?.branch === 'string' && result.merge?.status !== 'merged')
      if (open.length === 0) {
        if ((chain.earlyConflicts ?? []).length > 0) store.update(chain.chainId, (record) => { record.earlyConflicts = [] })
        return
      }
      const refs = [{ id: 'HEAD', ref: 'HEAD' }, ...open.map(result => ({ id: result.id, ref: result.worktree.branch }))]
      const found = []
      for (let i = 0; i < refs.length; i += 1) {
        for (let j = i + 1; j < refs.length; j += 1) {
          const files = await mergeTreeConflicts({ cwd: chain.cwd, left: refs[i].ref, right: refs[j].ref })
          if (files.length > 0) found.push({ between: [refs[i].id, refs[j].id], files: files.slice(0, 20) })
        }
      }
      const key = item => `${item.between.join('+')}:${item.files.join(',')}`
      const before = new Set((chain.earlyConflicts ?? []).map(key))
      const fresh = found.filter(item => !before.has(key(item)))
      if (fresh.length === 0 && found.length === (chain.earlyConflicts ?? []).length) return
      const at = new Date().toISOString()
      store.update(chain.chainId, record => { record.earlyConflicts = found.map(item => ({ ...item, at })) })
      this.statusCache = null
      for (const item of fresh) this.record(store, chain.chainId, { kind: 'cluster.conflict-early', actor: 'system', detail: item })
      if (fresh.length === 0) return
      const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
      this.notifyAgent(head, renderEarlyConflictNotice({ chainId: chain.chainId, conflicts: fresh }))
    } catch (error) {
      this.warn(`could not try the merges of ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /**
   * Wake the cluster head when a worker gets features passing.
   * A worker's evidence is a claim; the head has to re-run the verify commands,
   * so it gets a short notice instead of discovering the pass on its next poll.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} agent - the worker that reported.
   * @param {{ features?: Array<object> }|undefined} document - the updated features.
   * @param {Array<object>} passed - features that flipped to passing in this checkpoint.
   * @returns {void}
   */
  notifyClusterHead(chain, store, agent, document, passed) {
    if (agent === undefined) return
    const workerId = agent.session?.id ?? agent.id
    if (typeof workerId !== 'string' || workerId.length === 0) return
    const headId = chain.currentSessionId
    if (typeof headId !== 'string' || headId === workerId) return
    const head = this.ctx.get('agents')?.get(headId)
    if (head === undefined) return
    const features = document?.features ?? []
    const owned = features.filter(feature => feature.assignedSessionId === workerId)
    const remaining = owned.filter(feature => !feature.passes).map(feature => feature.id)
    try {
      this.notifyAgent(head, renderWorkerReportNotice({
        chainId: chain.chainId,
        truthDir: join(store.truthDir, chain.chainId),
        workerSessionId: workerId,
        passed: passed.map(feature => ({
          id: feature.id,
          title: feature.title ?? '',
          coverage: feature.coverage ?? null,
        })),
        remaining,
        total: owned.length,
      }), { deliver: 'inject' })
    } catch (error) {
      this.warn(`could not queue the worker report to ${headId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /**
   * Create a child session and hand it a slice of the chain's features.
   * Only the chain's current session may delegate, so a delegated session
   * cannot fan out further and a stale session cannot take over.
   * @param {{ agent: object, features: string[], note?: string, agentPreset?: string }} input - spawn input.
   * @returns {Promise<object>} the created child session.
   */
  async spawn({ agent, features, note, agentPreset, workerMcp }) {
    checkWorkerMcp(workerMcp)
    const membership = this.locate(agent.session)
    if (membership === undefined) throw new RelayError(RELAY_CODES.notFound, 'this session does not belong to a chain')
    const { chain, store } = membership
    if (chain.currentSessionId !== agent.session.id) {
      throw new RelayError(RELAY_CODES.invalid, 'only the chain\'s current session can delegate work')
    }
    if (chain.status !== 'active' && chain.status !== 'initializing') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; resume it before delegating`)
    }
    if (!Array.isArray(features) || features.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'features must name at least one feature to delegate')
    }
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
    const byId = new Map(document.features.map(feature => [feature.id, feature]))
    const queue = chain.delegationQueue ?? []
    const selected = []
    for (const id of features) {
      const feature = byId.get(id)
      if (feature === undefined) throw new RelayError(RELAY_CODES.invalid, `feature ${id} does not exist`)
      if (feature.passes) throw new RelayError(RELAY_CODES.invalid, `feature ${id} already passes`)
      // #120 2.2: not sent out again as it was.
      const replan = this.replanRefusal(chain, id)
      if (replan !== undefined) throw new RelayError('replan_required', replan)
      // GitHub #95: reserved by a delegation that waits for a session place.
      const queued = queue.findIndex(entry => entry.features.includes(id))
      if (queued >= 0) throw new RelayError(RELAY_CODES.invalid, `feature ${id} waits in the delegation queue (number ${queued + 1}); it opens by itself once a background session place frees`)
      if (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0) {
        throw new RelayError(RELAY_CODES.invalid, `feature ${id} is already delegated to ${feature.assignedSessionId}`)
      }
      // GitHub #82 C9: a waiting launch group opens by itself (in its own worktree, when it has one) once its
      // dependencies pass; taken now, the group could not open.
      const waiting = (chain.launchPlan?.results ?? []).find(result => result?.waiting === true && (chain.launchPlan.groups?.find(group => group.id === result.id)?.features ?? []).includes(id))
      if (waiting !== undefined) {
        throw new RelayError(RELAY_CODES.invalid, waiting.waitsForSpace ? waiting.reason : waiting.waitsForSlot === true
          ? `feature ${id} belongs to launch group ${waiting.id}, which opens by itself once a background session place frees (maxConcurrentSessions)`
          : waiting.waitsForClean === true
            ? `feature ${id} belongs to launch group ${waiting.id}, which opens by itself once the workspace's uncommitted changes are committed or stashed`
            : `feature ${id} belongs to launch group ${waiting.id}, which opens by itself once ${(waiting.waitsFor ?? []).join(', ') || 'its dependencies'} pass`)
      }
      selected.push(feature)
    }

    // K5: a worktree group's features are worked in its worktree, by a cluster worker the group records.
    const { result: group, mixed } = this.worktreeGroupOf(chain, selected.map(feature => feature.id))
    if (mixed) {
      throw new RelayError(RELAY_CODES.invalid, `some of these features belong to worktree group ${group.id} and some do not: delegate that group's features in a call of their own, so that its worker opens in the group's worktree`)
    }

    // K51: a worktree takes one worker at a time; two sessions in one checkout fight over its index and branch. A spawn
    // under way holds the chain until its worker is recorded on the group: a second call meanwhile would pass the check below.
    // GitHub #82 C3: any spawn: the hold is one per chain, and a spawn that took it over a merge would end it under the merge.
    if (this.busyChains.has(chain.chainId)) {
      throw new RelayError(RELAY_CODES.busy, `chain ${chain.chainId} is busy; retry in a moment${this.busyChains.heldNote(chain.chainId)}`)
    }
    const holder = group === undefined ? undefined : this.worktreeHolder(chain, document, group)

    const controller = this.ctx.get('sessionController')
    if (controller === undefined) throw new RelayError(RELAY_CODES.invalid, 'this Host cannot create sessions')

    // EFF2: recorded before the worker opens, so its first prompt already runs with the chosen servers.
    if (workerMcp !== undefined) store.update(chain.chainId, (record) => { record.workerMcp = workerMcp })
    // GitHub #97: more features than this chain's workers finish before their context runs out come back to be split.
    const size = this.delegationSize(chain, store)
    const sized = result => (selected.length > size.limit ? { ...result, warning: `${size.basis}; this delegation has ${selected.length}. Consider giving one worker at most ${size.limit} at a time and the rest to another, so fewer come back to be split.` } : result)
    // GitHub #95: every place taken, or earlier delegations still waiting for one: this one waits in line behind them.
    // GitHub #114: a worktree takes one worker at a time: with another at work in it, the delegation waits in line and
    // opens by itself once that worker is done (drainDelegations skips it until then).
    if (holder !== undefined) return sized(this.queueDelegation(chain, store, selected, { note, agentPreset, actor: agent.session.id, worktree: { group: group.id, holder: holder.sessionId } }))
    const full = this.capacityRefusal?.() ?? controller.capacityRefusal?.() ?? null
    // #116 7.1: behind the delegations that wait for a place, not those that wait only for their own group's worktree.
    const waitingForPlace = queue.filter((entry) => {
      const { result: waitsIn } = this.worktreeGroupOf(chain, entry.features)
      return waitsIn === undefined || this.worktreeHolder(chain, document, waitsIn) === undefined
    })
    if (full !== null || waitingForPlace.length > 0) return sized(this.queueDelegation(chain, store, selected, { note, agentPreset, actor: agent.session.id, reason: full ?? 'earlier delegations are still waiting in the queue (for a session place or their worktree); this one goes behind them' }))
    this.busyChains.add(chain.chainId)
    try {
      return sized(await this.openDelegatedWorker(chain, store, agent, selected, group, { note, agentPreset, actor: agent.session.id }))
    } catch (error) {
      // A place taken between the look above and the open.
      if (isSlotRefusal(error)) return sized(this.queueDelegation(chain, store, selected, { note, agentPreset, actor: agent.session.id, reason: error instanceof Error ? error.message : String(error) }))
      throw error
    } finally {
      this.busyChains.delete(chain.chainId)
    }
  },

  /**
   * GitHub #97: how many features one worker of this chain finishes before its context runs out: the mean of what the
   * workers it returned had passed (at least 1), or DELEGATION_SIZE before any returned.
   * @returns {{ limit: number, basis: string }} the size, and what it rests on, as the head reads it.
   */
  delegationSize(chain, store) {
    const returned = store.readAudit(chain.chainId, 5000).filter(record => record.kind === 'worker.returned' && typeof record.detail?.passed === 'number')
    if (returned.length === 0) return { limit: DELEGATION_SIZE, basis: `A worker finishes about ${DELEGATION_SIZE} features before its context runs out (no worker of this chain has run out yet)` }
    const mean = returned.reduce((sum, record) => sum + record.detail.passed, 0) / returned.length
    const limit = Math.max(1, Math.round(mean))
    return { limit, basis: `The workers of this chain that ran out of context had finished ${limit} feature${limit === 1 ? '' : 's'} on average (${returned.length} returned)` }
  },

  /** The worker of a delegation, in its worktree group's worktree when its features belong to one. */
  async openDelegatedWorker(chain, store, agent, selected, group, { note, agentPreset, actor }) {
    if (group === undefined) return this.spawnWorker(chain, store, agent, selected, { note, agentPreset, actor })
    const { worktree } = group
    const created = await this.spawnWorker(chain, store, agent, selected, { note, agentPreset, actor, cluster: true, cwd: worktree.sessionCwd ?? worktree.path, worktree })
    store.update(chain.chainId, record => {
      record.launchPlan = { ...record.launchPlan, results: record.launchPlan.results.map(item => (item.id === group.id ? { ...item, sessionId: created.sessionId } : item)) }
    })
    return created
  },

  /**
   * GitHub #95: a delegation that found every background session place taken waits in line on the chain record, its
   * features reserved, and opens by itself once a place frees (drainDelegations, each slotRetryMs); the head hears then.
   * @returns {object} what relay_spawn answers.
   */
  queueDelegation(chain, store, selected, { note, agentPreset, actor, reason, worktree }) {
    const entry = { id: randomUUID().slice(0, 8), features: selected.map(feature => feature.id), note: typeof note === 'string' ? note : '', ...(typeof agentPreset === 'string' ? { agentPreset } : {}), by: actor, at: new Date().toISOString() }
    store.update(chain.chainId, (record) => { record.delegationQueue = [...(record.delegationQueue ?? []), entry] })
    const position = store.readChain(chain.chainId)?.delegationQueue?.length ?? 1
    // GitHub #114: one that waits for its worktree waits for no session place (GitHub #85: those go first).
    if (worktree === undefined) this.noteSlotWait(`${chain.chainId}\nspawn\n${entry.id}`)
    const why = worktree === undefined ? String(reason) : `the worktree of group ${worktree.group} is in use by worker ${worktree.holder}`
    this.record(store, chain.chainId, { kind: 'delegation.queued', actor, detail: { features: entry.features, position, reason: why.slice(0, 300), ...(worktree === undefined ? {} : { worktree: worktree.group }) } })
    this.statusCache = null
    this.scheduleDelegationRetry(chain.chainId)
    return {
      chainId: chain.chainId,
      queued: true,
      position,
      features: entry.features,
      message: worktree === undefined
        ? `Every background session place is taken (${String(reason).slice(0, 200)}). The delegation waits as number ${position} and opens by itself once a place frees; you are told then. Its features stay reserved: do not work on them or delegate them again.`
        : `The worktree of group ${worktree.group} is in use by worker ${worktree.holder}, and one worker at a time works in it. The delegation waits as number ${position} and opens by itself in that worktree once that worker is done; you are told then. Its features stay reserved: do not work on them or delegate them again, and go on with other work.`,
    }
  },

  /** GitHub #95: try the chain's queued delegations again after slotRetryMs (one timer per chain). */
  scheduleDelegationRetry(chainId) {
    if (this.delegationTimers.has(chainId) || this.unloaded) return
    const handle = setTimeout(() => {
      this.delegationTimers.delete(chainId)
      if (this.unloaded) return
      void this.drainDelegations(chainId)
        .catch(error => this.warn(`could not open the queued delegations of ${chainId}: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          try {
            if ((this.findChain(chainId).chain.delegationQueue ?? []).length > 0) this.scheduleDelegationRetry(chainId)
          } catch { /* the chain is gone */ }
        })
    }, this.slotRetryMs())
    handle.unref?.()
    this.delegationTimers.set(chainId, handle)
  },

  /**
   * GitHub #95: open the queued delegations of a chain, first in first, while places are free. One whose features all
   * pass or were taken meanwhile is dropped; one that fails otherwise gives its features back to the head, who is told.
   * Nothing happens while the chain is paused, busy, or has no live head (a handoff): the timer comes back.
   * @param {string} chainId - chain identity.
   * @returns {Promise<void>}
   */
  async drainDelegations(chainId) {
    let found
    try {
      found = this.findChain(chainId)
    } catch {
      return
    }
    const { chain, store } = found
    if ((chain.delegationQueue ?? []).length === 0) return
    const remove = (entry) => {
      store.update(chain.chainId, (record) => {
        const rest = (record.delegationQueue ?? []).filter(item => item.id !== entry.id)
        if (rest.length > 0) record.delegationQueue = rest
        else delete record.delegationQueue
      })
      this.endSlotWait(`${chain.chainId}\nspawn\n${entry.id}`)
      this.statusCache = null
    }
    if (chain.status === 'done' || chain.status === 'failed') {
      for (const entry of chain.delegationQueue) remove(entry)
      return
    }
    if (chain.status !== 'active' && chain.status !== 'initializing') return
    if (this.busyChains.has(chain.chainId)) return
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    const controller = this.ctx.get('sessionController')
    if (head === undefined || controller === undefined) return
    this.busyChains.add(chain.chainId)
    try {
      for (const entry of chain.delegationQueue) {
        const current = store.readChain(chain.chainId)
        const byId = new Map((store.readFeatures(chain.chainId)?.features ?? []).map(feature => [feature.id, feature]))
        const selected = entry.features.map(id => byId.get(id)).filter(feature => feature !== undefined && feature.passes !== true && !(typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0))
        if (selected.length === 0) {
          remove(entry)
          this.record(store, chain.chainId, { kind: 'delegation.unqueued', actor: 'host', detail: { features: entry.features, reason: 'its features pass or were taken meanwhile' } })
          continue
        }
        // #120 5.7: one that reached the failure limit while it waited is not sent out as it was, as spawn refuses it.
        const held = selected.map(feature => this.replanRefusal(current, feature.id)).find(refused => refused !== undefined)
        if (held === undefined && (this.capacityRefusal?.() ?? controller.capacityRefusal?.() ?? null) !== null) {
          this.noteSlotWait(`${chain.chainId}\nspawn\n${entry.id}`)
          break
        }
        const { result: group, mixed } = this.worktreeGroupOf(current, selected.map(feature => feature.id))
        // A worktree takes one worker at a time: this one waits for the group's worker to be done.
        if (held === undefined && group !== undefined && this.worktreeHolder(current, { features: [...byId.values()] }, group) !== undefined) continue
        let failure = held !== undefined ? held : mixed ? `some of its features belong to worktree group ${group.id} and some do not` : null
        if (failure === null) {
          try {
            const created = await this.openDelegatedWorker(current, store, head, selected, group, { note: entry.note, agentPreset: entry.agentPreset, actor: 'host' })
            remove(entry)
            this.record(store, chain.chainId, { kind: 'delegation.dequeued', actor: 'host', detail: { sessionId: created.sessionId, features: created.features } })
            try {
              this.notifyAgent(head, renderQueuedDelegationNotice({ chainId: chain.chainId, sessionId: created.sessionId, features: created.features }))
            } catch (error) {
              this.warn(`could not tell ${chain.currentSessionId} that a queued delegation opened: ${error instanceof Error ? error.message : String(error)}`)
            }
            continue
          } catch (error) {
            if (isSlotRefusal(error)) {
              this.noteSlotWait(`${chain.chainId}\nspawn\n${entry.id}`)
              break
            }
            failure = error instanceof Error ? error.message : String(error)
          }
        }
        remove(entry)
        this.record(store, chain.chainId, { kind: 'delegation.unqueued', actor: 'host', detail: { features: entry.features, reason: failure.slice(0, 300) } })
        try {
          this.notifyAgent(head, renderQueuedDelegationNotice({ chainId: chain.chainId, features: selected.map(feature => feature.id), reason: failure }))
        } catch (error) {
          this.warn(`could not tell ${chain.currentSessionId} that a queued delegation failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      this.busyChains.delete(chain.chainId)
    }
  },

  /**
   * K51 / GitHub #114: the worker at work in a worktree group's worktree (not retired, with a feature of its own still
   * open), or undefined when the worktree is free.
   * @param {object} chain - chain record.
   * @param {{ features: object[] }} document - features.json.
   * @param {object} group - the group's launch result.
   * @returns {object|undefined} the worker's session entry.
   */
  worktreeHolder(chain, document, group) {
    const holder = chain.sessions.find(session => session.sessionId === group.sessionId)
    if (holder === undefined || (holder.retiredAt !== null && holder.retiredAt !== undefined)) return undefined
    return (document?.features ?? []).some(feature => feature.assignedSessionId === holder.sessionId && !feature.passes) ? holder : undefined
  },

  /**
   * GitHub #114: the features of the unmerged worktree groups whose worktree another worker is at work in: the head
   * cannot work them (they are built in that worktree) nor delegate them now (they queue), so it is not nudged to.
   * @param {object} chain - chain record.
   * @param {{ features: object[] }} document - features.json.
   * @returns {Set<string>} feature ids.
   */
  occupiedWorktreeFeatures(chain, document) {
    const out = new Set()
    for (const result of chain.launchPlan?.results ?? []) {
      if (result?.launched !== true || typeof result.worktree?.path !== 'string' || result.merge?.status === 'merged') continue
      if (this.worktreeHolder(chain, document, result) === undefined) continue
      for (const id of chain.launchPlan.groups?.find(group => group.id === result.id)?.features ?? []) out.add(id)
    }
    return out
  },

  /**
   * K5: the unmerged worktree group of the launch that holds every one of `ids`. `mixed` when one holds
   * some of them but not all (a merged group's worktree may be gone: its reopened features are worked in the workspace).
   * @param {object} chain - chain record.
   * @param {string[]} ids - feature ids.
   * @returns {{ result: object|undefined, mixed: boolean }} the group's launch result.
   */
  worktreeGroupOf(chain, ids) {
    const wanted = new Set(ids)
    for (const result of chain.launchPlan?.results ?? []) {
      if (result.worktree === undefined || result.merge?.status === 'merged') continue
      const inside = (chain.launchPlan.groups?.find(candidate => candidate.id === result.id)?.features ?? []).filter(id => wanted.has(id)).length
      if (inside === wanted.size) return { result, mixed: false }
      if (inside > 0) return { result, mixed: true }
    }
    return { result: undefined, mixed: false }
  },

  /**
   * L12: take a session this plugin opened for a group out of the session list when the opening failed. DSH has no
   * way to delete a session; the workspace archive is its native way out of the list, and stops what it still runs.
   * @param {string} sessionId - the session the failed opening created.
   * @returns {Promise<void>} settles once archived (or the failure is logged).
   */
  async closeOpenedSession(sessionId) {
    const registry = this.ctx.get('workspaceRegistry')
    if (typeof registry?.archiveSession !== 'function') {
      this.warn(`could not close ${sessionId}: this Host has no workspace archive`)
      return
    }
    try {
      await registry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      this.warn(`could not close ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /**
   * Create one worker session, hand it the selected features, and deliver its delegation prompt.
   * Shared by `spawn` (a model delegating) and `launchCluster` (a human confirming a plan), so
   * the two cannot drift apart. The caller validated the features and owns `busyChains`.
   * On failure the delegation is released again and `delegation.failed` is recorded.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} parentAgent - live session the worker continues; it supplies the preset and is the parent.
   * @param {Array<object>} selected - feature objects the worker owns.
   * @param {{ note?: string, agentPreset?: string, actor: string, cluster?: boolean, group?: object, cwd?: string, worktree?: { path: string, branch: string }, created?: (sessionId: string) => void }} options - audit actor; `created` hears the new session's id before its features are assigned (M23); `cluster` lets the worker use subagents and skips plan mode inheritance; codex-relay: `cwd` and `worktree` put the worker in a group's worktree.
   * @returns {Promise<object>} the created worker session.
   */
  async spawnWorker(chain, store, parentAgent, selected, { note, agentPreset, actor, cluster, group, cwd, worktree, created: onCreated }) {
    const controller = this.ctx.get('sessionController')
    if (controller === undefined) throw new RelayError(RELAY_CODES.invalid, 'this Host cannot create sessions')
    let createdSessionId
    try {
      const preset = agentPreset ?? this.presetFor(parentAgent)
      const created = await this.createSession(controller, {
        cwd: cwd ?? chain.cwd,
        parentSessionId: parentAgent?.session?.id,
        ...(preset === undefined ? {} : { agentPreset: preset }),
      })
      createdSessionId = created.sessionId
      // M23: a group's opening records its session before the features are its.
      onCreated?.(createdSessionId)
      const joinedAt = new Date().toISOString()

      store.patchFeatures(chain.chainId, selected.map(feature => ({
        id: feature.id,
        assignedSessionId: createdSessionId,
      })))
      for (const feature of selected) {
        this.record(store, chain.chainId, {
          kind: 'feature.assigned',
          actor,
          detail: { id: feature.id, from: null, to: createdSessionId },
        })
      }
      store.update(chain.chainId, record => {
        record.sessions.push({
          sessionId: createdSessionId,
          role: 'worker',
          index: record.sessions.length,
          joinedAt,
          compactions: 0,
          parentSessionId: parentAgent.session.id,
        })
        record.lastError = null
      })
      const settled = store.readChain(chain.chainId)
      if (settled !== undefined) this.remember(settled, store)
      this.members.set(createdSessionId, { chainId: chain.chainId, truthDir: store.truthDir })
      this.misses.delete(createdSessionId)
      this.statsFor(createdSessionId)

      const child = this.ctx.get('agents')?.get(createdSessionId)
      if (child !== undefined) {
        const inheritedPreset = this.inheritPermission(chain, store, parentAgent, child)
        // A cluster launch happens after the plan was approved, so the worker must not start in plan mode.
        if (cluster !== true) this.inheritPlanMode(chain, store, parentAgent, child)
        if (inheritedPreset !== undefined) {
          store.update(chain.chainId, record => {
            const entry = record.sessions.find(session => session.sessionId === createdSessionId)
            if (entry !== undefined) entry.permissionPreset = inheritedPreset
          })
        }
        this.applyWorkerPolicy(child)
        try {
          this.ctx.get('sessionTitle')?.rename(child.session, sessionTitle('subtask', { title: chain.title }))
        } catch {
          /* naming is advisory */
        }
      }

      const setup = worktree === undefined ? undefined : await worktreeSetup(worktree.path).catch(() => undefined)
      const prompt = renderDelegationPrompt({
        chain,
        truthDir: join(store.truthDir, chain.chainId),
        parentSessionId: parentAgent.session.id,
        features: selected,
        note: typeof note === 'string' ? note : '',
        traps: store.readTraps(chain.chainId),
        cluster: cluster === true,
        worktree,
        setup,
        sources: this.sourcesForPrompt(chain),
        attempts: store.readChain(chain.chainId)?.attempts,
      })
      await controller.prompt({
        requestId: `relay-spawn-${chain.chainId}-${createdSessionId}-${randomUUID().slice(0, 8)}`,
        sessionId: createdSessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, AbortSignal.timeout(60_000))
      // Seed the goal only after the task prompt is accepted: an idle worker
      // with an armed goal could otherwise receive a goal round before its brief.
      this.seedClusterWorkerGoal(chain,store,createdSessionId,group)

      this.record(store, chain.chainId, {
        kind: 'delegation.created',
        actor,
        detail: { childSessionId: createdSessionId, features: selected.map(feature => feature.id), note: note ?? '', promptChars: prompt.length },
      })
      return {
        chainId: chain.chainId,
        sessionId: createdSessionId,
        features: selected.map(feature => feature.id),
        parentSessionId: parentAgent.session.id,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Release the delegation so the parent can retry with the same features.
      if (createdSessionId !== undefined) {
        // L12: the session that was opened leaves the session list (and stops) instead of holding a place there.
        await this.closeOpenedSession(createdSessionId)
        try {
          store.patchFeatures(chain.chainId, selected.map(feature => ({ id: feature.id, assignedSessionId: null })))
          store.update(chain.chainId, record => {
            record.sessions = record.sessions.filter(session => session.sessionId !== createdSessionId)
          })
        } catch (cleanupError) {
          this.warn(`could not release delegation ${createdSessionId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
        }
      }
      // 0.2.144: a queued delegation waiting for a session place is not a failed one; a real failure is still named.
      if (!isSlotRefusal(error)) {
        this.record(store, chain.chainId, {
          kind: 'delegation.failed',
          actor,
          detail: { features: selected.map(feature => feature.id), error: message },
        })
      }
      throw error instanceof RelayError ? error : new RelayError(RELAY_CODES.io, `spawn failed: ${message}`)
    }
  },

  /**
   * Check a cluster launch plan against the feature list and name its groups.
   * The model's proposal and a human's edit in the panel go through the same rules.
   * @param {{ features: Array<object> }} document - normalized features.
   * @param {unknown} groups - candidate groups `{ title, features, isolation, reason }`.
   * @returns {Array<{ id: string, title: string, features: Array<string>, isolation: string, reason: string }>} groups with ids `G1`... by position.
   */
  validateClusterGroups(document, groups, opened = new Set()) {
    const [first] = this.clusterGroupIssues(document, groups, opened)
    if (first !== undefined) throw new RelayError(RELAY_CODES.invalid, first.message)
    return groups.map((group, index) => (
      { id: `G${index + 1}`, title: group.title.trim(), features: group.features.slice(), isolation: group.isolation, reason: group.reason.trim() }
    ))
  },

  /**
   * Every rule a launch plan breaks, not only the first. The one implementation behind `validateClusterGroups`
   * (which throws the first) and `launchIssues` (which lists them all). `index` is the position in `groups`.
   * @param {{ features: Array<object> }} document - normalized features.
   * @param {unknown} groups - candidate groups `{ title, features, isolation, reason }`.
   * @returns {Array<{ code: string, message: string }>} issues in rule order; empty when the plan is valid.
   */
  clusterGroupIssues(document, groups, opened = new Set()) {
    const max = this.config.maxClusterSessions
    if (!Array.isArray(groups) || groups.length === 0) {
      return [{ code: 'invalid-groups', message: 'groups must be a non-empty array' }]
    }
    const issues = []
    if (groups.length > max) {
      issues.push({ code: 'invalid-groups', message: `a cluster launch may open at most ${max} groups, got ${groups.length}` })
    }
    const byId = new Map(document.features.map(feature => [feature.id, feature]))
    /** Feature id to the position of the group that owns it. @type {Map<string, number>} */
    const owner = new Map()
    /** Positions of the groups that are shaped well enough to look inside. @type {Array<number>} */
    const readable = []
    groups.forEach((group, index) => {
      const label = `groups[${index}]`
      const malformed = message => issues.push({ code: 'invalid-groups', message, index })
      if (group === null || typeof group !== 'object') return malformed(`${label} must be an object`)
      if (typeof group.title !== 'string' || group.title.trim().length === 0) malformed(`${label}.title must be a non-empty string`)
      const featuresOk = Array.isArray(group.features) && group.features.length > 0 && group.features.every(item => typeof item === 'string')
      if (!featuresOk) malformed(`${label}.features must be a non-empty array of feature ids`)
      if (group.isolation !== 'shared' && group.isolation !== 'worktree') malformed(`${label}.isolation must be shared or worktree`)
      if (typeof group.reason !== 'string' || group.reason.trim().length === 0) malformed(`${label}.reason must be a non-empty string`)
      if (!featuresOk) return undefined
      readable.push(index)
      for (const featureId of group.features) {
        const feature = byId.get(featureId)
        if (feature === undefined) {
          issues.push({ code: 'unknown-feature', message: `feature ${featureId} does not exist`, feature: featureId, index })
          continue
        }
        if (feature.passes) {
          issues.push({ code: 'feature-passes', message: `feature ${featureId} already passes`, feature: featureId, index })
        } else if (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0 && !opened.has(feature.assignedSessionId)) {
          // GitHub #82 C8: not a worker this plan's own interrupted launch opened (`launchPlan.partial`).
          issues.push({
            code: 'feature-delegated',
            message: `feature ${featureId} is already delegated to ${feature.assignedSessionId}`,
            feature: featureId,
            index,
          })
        }
        if (owner.has(featureId)) {
          issues.push({
            code: 'duplicate-feature',
            message: `feature ${featureId} appears in more than one group (G${owner.get(featureId) + 1} and G${index + 1})`,
            feature: featureId,
            index,
          })
        } else {
          owner.set(featureId, index)
        }
      }
      return undefined
    })
    const checked = new Set()
    for (const index of readable) {
      for (const featureId of groups[index].features) {
        if (!byId.has(featureId) || checked.has(featureId)) continue
        checked.add(featureId)
        for (const dependency of byId.get(featureId).dependsOn ?? []) {
          if (!byId.has(dependency)) {
            issues.push({
              code: 'missing-dependency',
              message: `feature ${featureId} depends on ${dependency}, which is not in features.json`,
              feature: featureId,
              dependency,
              index,
            })
            continue
          }
          const dependencyIndex = owner.get(dependency)
          if (dependencyIndex !== undefined && dependencyIndex !== index) {
            issues.push({
              code: 'cross-group-dependency',
              message: `feature ${featureId} (group G${index + 1}) depends on ${dependency} (group G${dependencyIndex + 1}); put both in the same group`,
              feature: featureId,
              dependency,
              index,
              dependencyIndex,
            })
          }
        }
      }
    }
    // GitHub #124 2.6: a group opens once every dependency outside it passes, so it is one step of the order: a feature of no
    // group that waits for it, and that it waits for, leaves both waiting for ever.
    const step = id => (owner.has(id) ? `G${owner.get(id) + 1}` : id)
    const edges = new Map()
    for (const feature of document.features) {
      if (feature.passes) continue
      const from = step(feature.id)
      edges.set(from, [...(edges.get(from) ?? []), ...(feature.dependsOn ?? []).filter(id => byId.get(id)?.passes === false).map(step).filter(to => to !== from || !owner.has(feature.id))])
    }
    const told = new Set()
    for (const from of edges.keys()) {
      const cycle = told.has(from) ? null : wayBack(edges, from)
      if (cycle === null) continue
      for (const at of cycle) told.add(at)
      issues.push({ code: 'dependency-cycle', message: `these wait for each other and would never open: ${[...cycle, from].join(' -> ')}; change dependsOn, or put the features between them into the group` })
    }
    return issues
  },

  /**
   * Record the launch plan the planning session proposes; a human confirms it later.
   * Opens nothing: the only way to start the sessions is `launchCluster`, which no tool reaches.
   * @param {{ agent: object, groups: Array<object>, note?: string }} input - proposal.
   * @returns {object} the stored plan and its conflicts.
   */
  proposeCluster({ agent, groups, note, workerMcp }) {
    checkWorkerMcp(workerMcp)
    const membership = this.locate(agent.session)
    if (membership === undefined) throw new RelayError(RELAY_CODES.invalid, 'this session does not belong to a chain')
    const { chain, store } = membership
    if (chain.currentSessionId !== agent.session.id) {
      throw new RelayError(RELAY_CODES.invalid, 'only the chain\'s current session can propose a launch')
    }
    if (chain.status !== 'planning') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; only a planning chain can take a launch proposal`)
    }
    if (this.planActive(agent)) {
      throw new RelayError(RELAY_CODES.invalid, 'the plan is not approved yet; present it through exit_plan_mode first')
    }
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
    // OPT21: the launch freezes the list; it needs its acceptance items first.
    const lacking = this.config.requireAcceptance ? document.features.filter(feature => !(Array.isArray(feature.acceptance) && feature.acceptance.some(item => typeof item === 'string' && item.trim().length > 0))).map(feature => feature.id) : []
    if (lacking.length > 0) throw new RelayError(RELAY_CODES.invalid, `every feature needs at least one acceptance item before the launch; missing on ${lacking.slice(0, 20).join(', ')}`)
    // #120 4.2: nor with a feature too large for one working session.
    const tooLarge = tooLargeFeatures(document.features)
    if (tooLarge.length > 0) throw new RelayError('feature_too_large', tooLargeMessage(tooLarge))
    // GitHub #123: nor with pages no user journey walks.
    const unwalked = unwalkedPages(document.features)
    if (unwalked.length > 0) throw new RelayError('journeys_missing', unwalkedPagesMessage(unwalked))
    // SB4: the launch freezes the list; every baseline item needs a feature or an exclusion first.
    const sources = this.baselineFor(chain)
    if (sources?.error !== undefined) throw new RelayError(SOURCE_CODES.invalid, `${sources.error.message}; fix the baseline file before proposing the launch`)
    if (sources?.baseline !== undefined) {
      const { unmapped, unknown } = mappingIssues(sources.baseline, document.features, document.excludedSources ?? [])
      if (unknown.length > 0) throw new RelayError(SOURCE_CODES.unknown, `not in the baseline ${chain.sources.file}: ${unknown.slice(0, 20).map(entry => `${entry.id} (${entry.where})`).join(', ')}`)
      if (unmapped.length > 0) throw new RelayError(SOURCE_CODES.unmapped, `every baseline item needs a feature that lists it in "sources", or an entry in "excludedSources" with a reason; unmapped: ${unmapped.slice(0, 20).join(', ')}${unmapped.length > 20 ? ` and ${unmapped.length - 20} more` : ''}`)
      // S2-2: a kind is deferred or dropped, and a deferred item says where it goes.
      const badKinds = exclusionIssues(document.excludedSources ?? [])
      if (badKinds.length > 0) throw new RelayError(RELAY_CODES.invalid, `excludedSources: ${badKinds.join('; ')}`)
    }
    const validated = this.validateClusterGroups(document, groups)
    // GitHub #124 2.6: nor with a dependsOn that can never be met.
    const problems = dependencyProblems(document.features)
    if (problems.length > 0) throw new RelayError('dependencies_invalid', dependencyProblemsMessage(problems))
    const conflicts = clusterConflicts(document, validated, chain.cwd)
    store.update(chain.chainId, record => {
      record.launchPlan = {
        proposedAt: new Date().toISOString(),
        proposedBy: agent.session.id,
        groups: validated,
        note: typeof note === 'string' ? note : '',
        conflicts,
      }
      if (workerMcp !== undefined) record.workerMcp = workerMcp
      record.lastError = null
    })
    this.record(store, chain.chainId, {
      kind: 'cluster.proposed',
      actor: agent.session.id,
      detail: { groups: validated.length, conflicts: conflicts.length },
    })
    // GitHub #27: the launch freezes the list, so the mapping review judges it now.
    const mapping = this.maybeStartMappingReview(chain.chainId)
    // A plan nothing stands in the way of launches by itself; one with a mapping review launches when it passes.
    const fresh = store.readChain(chain.chainId) ?? chain
    const issues = this.launchIssues(fresh, store)
    if (issues.length === 0) void this.maybeAutoLaunch(chain.chainId)
    const waitingFor = issues.length === 0 ? 'nothing: the plugin launches the plan now' : issues.some(issue => issue.code === 'mapping-review') ? 'the mapping review; the plugin launches the plan when it passes' : 'a human to launch it in the relay panel'
    return { chainId: chain.chainId, groups: validated, conflicts, waitingFor, ...(issues.length > 0 ? { launchIssues: issues.map(issue => issue.message) } : {}), ...(mapping == null ? {} : { mappingReview: this.mappingReviewView(mapping) }) }
  },

  /**
   * The blocker a launch has to respect. A blocker mirrored from a blocked goal only holds while that goal is
   * blocked: when the planning head is loaded and its goal let go (or is gone), the mirror is stale and does not count,
   * even though no evaluation has cleared it yet.
   * @param {object} chain - chain record.
   * @returns {{ action?: string }|null} the effective blocker, or null.
   */
  effectiveLaunchBlocker(chain) {
    const blocker = chain.blocker ?? null
    if (blocker === null) return null
    if (typeof blocker.action === 'string' && blocker.action.startsWith(GOAL_BLOCKER_PREFIX)) {
      const head = this.ctx.get('agents')?.get(chain.currentSessionId)
      if (head !== undefined && this.goalOf(head)?.phase !== 'blocked') return null
    }
    return blocker
  },

  /**
   * Everything that stands between a planning chain and its launch: the preconditions of the chain first, and
   * only when none is broken, every rule the plan itself breaks. `launchCluster` throws the first, the panel
   * shows them all through `previewCluster`. Writes nothing.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {Array<object>} [groups] - the plan as a human edited it; the stored plan when absent.
   * @returns {Array<{ code: string, message: string }>} issues with `code` one of `no-plan`, `busy`, `not-loaded`,
   *   `plan-pending`, `blocker` (`action`), `invalid-groups` (`index`), `unknown-feature`, `feature-passes`,
   *   `feature-delegated`, `duplicate-feature` (`feature`, `index`), `missing-dependency` (`feature`, `dependency`, `index`),
   *   `cross-group-dependency` (`feature`, `dependency`, `index`, `dependencyIndex`).
   */
  launchIssues(chain, store, groups) {
    const issues = []
    if (!Array.isArray(chain.launchPlan?.groups) || chain.launchPlan.groups.length === 0) {
      issues.push({ code: 'no-plan', message: `chain ${chain.chainId} has no launch plan yet; the planning session must call relay_propose first` })
    }
    if (this.busyChains.has(chain.chainId)) {
      issues.push({ code: 'busy', message: `chain ${chain.chainId} is busy with another operation; try again in a moment` })
    }
    const head = this.ctx.get('agents')?.get(chain.currentSessionId)
    if (head === undefined) {
      issues.push({ code: 'not-loaded', message: 'the planning session is not loaded; open the planning session first' })
    } else if (this.planActive(head)) {
      issues.push({ code: 'plan-pending', message: 'the plan is not approved yet; approve it in the planning session first' })
    }
    const blocker = this.effectiveLaunchBlocker(chain)
    if (blocker !== null) {
      issues.push({
        code: 'blocker',
        message: `chain ${chain.chainId} has an open blocker ("${blocker.action ?? ''}"); clear it before launching`,
        action: blocker.action ?? '',
      })
    }
    // SB3: the launch freezes the list, so the baseline is confirmed first.
    const sources = this.baselineFor(chain)
    if (sources?.error !== undefined) issues.push({ code: 'sources-invalid', message: sources.error.message })
    else if (sources?.baseline !== undefined) {
      const pending = this.sourcesConfirmation(chain, sources.baseline, store.readFeatures(chain.chainId))
      if (pending === 'start' || pending === 'baseline') issues.push({ code: 'sources-unconfirmed', message: `confirm the source baseline ${chain.sources.file} (${sources.baseline.items.length} items) first` })
      // The list may still change between the proposal and the launch, which freezes it: map again here.
      const current = store.readFeatures(chain.chainId)
      if (current !== undefined) {
        const { unmapped, unknown } = mappingIssues(sources.baseline, current.features, current.excludedSources ?? [])
        if (unmapped.length === 0 && unknown.length === 0 && pending !== 'start' && pending !== 'baseline' && !this.mappingAllowsFreeze(chain, store)) {
          const state = chain.mappingReview ?? null
          issues.push({ code: 'mapping-review', message: state?.status === 'running' && this.mappingRuns.has(chain.chainId) ? 'the mapping review is checking the acceptance items against the source; the launch waits for it' : state?.status === 'failed' ? `the mapping review (round ${state.round}) found acceptance items short of their source; the planning session revises them and calls relay_propose again` : 'the list changed since its mapping review; the planning session calls relay_propose again to have it judged' })
        }
        if (unmapped.length > 0 || unknown.length > 0) issues.push({ code: 'sources-unmapped', message: `every baseline item needs a feature or an exclusion before the launch${unmapped.length > 0 ? `; unmapped: ${unmapped.slice(0, 20).join(', ')}` : ''}${unknown.length > 0 ? `; not in the baseline: ${unknown.slice(0, 20).map(entry => `${entry.id} (${entry.where})`).join(', ')}` : ''}` })
      }
    }
    // GitHub #104: design documents named without a baseline wait for a human's confirmation before the list is frozen.
    const absent = chain.sources == null ? this.noBaselineHold(chain, store) : undefined
    if (absent !== undefined) issues.push({ code: 'no-baseline', message: absent.message })
    if (issues.length > 0) return issues
    const document = store.readFeatures(chain.chainId)
    if (document === undefined) throw new RelayError(RELAY_CODES.notFound, `chain ${chain.chainId} has no features.json`)
    // The stored plan is checked again too: features may have passed or moved since it was proposed.
    const plan = groups ?? chain.launchPlan.groups
    issues.push(...this.clusterGroupIssues(document, plan, this.partiallyOpened(chain)))
    // GitHub #124 2.6: nor may a feature of no group wait for one that is not there (a plan is not proposed with one).
    const known = new Set(document.features.map(feature => feature.id))
    const grouped = new Set(Array.isArray(plan) ? plan.flatMap(group => (Array.isArray(group?.features) ? group.features : [])) : [])
    for (const feature of document.features) {
      if (feature.passes || grouped.has(feature.id)) continue
      for (const dependency of (feature.dependsOn ?? []).filter(id => !known.has(id))) {
        issues.push({ code: 'missing-dependency', message: `feature ${feature.id} depends on ${dependency}, which is not in features.json`, feature: feature.id, dependency })
      }
    }
    return issues
  },

  /**
   * K28: a plan with a worktree group needs the workspace free of uncommitted changes to tracked files (outside the
   * truth directory, which the plugin itself rewrites). Async, so `launchIssues` stays synchronous; both
   * `previewCluster` and `launchCluster` ask it, so the preview no longer passes a launch that then fails.
   * @returns {Promise<{ code: 'workspace-dirty', message: string, files: Array<string> }|undefined>} the issue, if any.
   */
  async worktreeLaunchIssue(chain, store, groups) {
    const plan = groups ?? chain.launchPlan?.groups
    if (!Array.isArray(plan) || !plan.some(group => group?.isolation === 'worktree')) return undefined
    // GitHub #88: only changes a worktree group would start without, by the files of its features and of what they
    // depend on; a group whose files are not all named counts every change.
    const document = store.readFeatures(chain.chainId)
    const paths = plan.filter(group => group?.isolation === 'worktree').map(group => this.groupPaths(document, group))
    const counts = paths.some(list => list === undefined) ? undefined : path => touchesPrefixes(path, paths.flat())
    let files
    try {
      files = await trackedChanges(chain.cwd, store.truthDir, counts)
    } catch {
      return undefined // not a git repository: each worktree group's launch reports that itself
    }
    return files.length === 0 ? undefined : { code: 'workspace-dirty', message: dirtyMessage(files), files }
  },

  /**
   * What a launch plan would run into, with the same rules `launchCluster` applies, and without writing anything.
   * The panel asks this while a human edits the plan, so it never has to carry a second copy of the rules.
   * @param {{ chainId: string, groups?: Array<object> }} input - chain, and the plan as the human edited it; the stored plan when absent.
   * @returns {{ issues: Array<object>, conflicts: Array<object>, waiting: Array<{ index: number, waitsFor: Array<string> }> }}
   *   `issues` is the full `launchIssues` list (a launch would be refused with the first); `conflicts` are
   *   `clusterConflicts` entries; `waiting` names the shared groups (by position) that would wait for features outside them.
   *   `conflicts` and `waiting` stay empty while there are issues.
   */
  async previewCluster({ chainId, groups }) {
    const { chain, store } = this.findChain(chainId)
    if (chain.status !== 'planning') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; only a planning chain can be launched`)
    }
    const input = Array.isArray(groups) ? groups : undefined
    const issues = this.launchIssues(chain, store, input)
    const dirty = await this.worktreeLaunchIssue(chain, store, input)
    if (dirty !== undefined) issues.push(dirty)
    if (issues.length > 0) return { issues, conflicts: [], waiting: [] }
    const document = store.readFeatures(chain.chainId)
    const plan = this.validateClusterGroups(document, input ?? chain.launchPlan.groups, this.partiallyOpened(chain))
    const waiting = []
    plan.forEach((group, index) => {
      // codex-relay: worktree groups open too, so they wait on their dependencies too.
      const waitsFor = this.unmetDependencies(document, group)
      if (waitsFor.length > 0) waiting.push({ index, waitsFor })
    })
    const result = { issues, conflicts: clusterConflicts(document, plan, chain.cwd), waiting }
    if (plan.some(g=>g.isolation==='worktree')) {
      try{result.storage=await storagePlan(this.config,0,chain.cwd)}
      catch{result.storage={available:0,warning:'容量未知，请检查工作树目录'}}
      // Suggest changes only for groups with known, disjoint file scopes.
      // Revalidate the user's edited plan during the normal launch.
      if (document.features.every(f=>f.files?.length) && !chain.launchPlan?.partial?.length) {
        const allShared = plan.map(g=>({...g,isolation:'shared'}))
        const unsafe = new Set(clusterConflicts(document,allShared,chain.cwd).flatMap(c=>c.groups))
        const shareable = plan.filter(g=>g.isolation==='worktree' && !unsafe.has(g.id)).map(g=>g.id)
        if (shareable.length) result.shareable = shareable
      }
    }
    return result
  },

  /**
   * Launch a proposed plan by itself once nothing stands in its way: no issue `launchCluster` would refuse with (the
   * mapping review passed, the baseline is confirmed, no blocker) and a clean workspace for worktree groups. The human
   * pressed launch within seconds every time; the card is left for a launch that cannot go by itself, with why.
   * @param {string} chainId - chain id.
   * @returns {Promise<boolean>} whether it launched.
   */
  async maybeAutoLaunch(chainId) {
    // H15: only the DSH that holds the chain launches it.
    if (!this.claims.claim(chainId)) return false
    let chain
    let store
    try {
      ({ chain, store } = this.findChain(chainId))
    } catch {
      return false
    }
    if (chain.status !== 'planning' || !Array.isArray(chain.launchPlan?.groups) || chain.launchPlan.launchedAt !== undefined) return false
    // GitHub #82 C8: 'running' left by a Host that stopped mid-launch is not running here: it goes again.
    if (chain.launchPlan.auto?.status === 'running' && this.autoLaunching.has(chain.chainId)) return false
    const mark = auto => store.update(chain.chainId, record => { if (record.launchPlan !== undefined && record.launchPlan !== null) record.launchPlan = { ...record.launchPlan, auto } })
    // H01: every caller drops this promise; the first write and the issue check sit inside the try, so a write that
    // fails here warns and leaves the launch card instead of rejecting into the Host (which exits on it).
    try {
      if (this.launchIssues(chain, store).length > 0) return false
      this.autoLaunching.add(chain.chainId)
      mark({ status: 'running', at: new Date().toISOString() })
      this.statusCache = null
      const dirty = await this.worktreeLaunchIssue(chain, store)
      if (dirty !== undefined) throw new RelayError(RELAY_CODES.invalid, dirty.message)
      this.record(store, chain.chainId, { kind: 'cluster.auto-launch', actor: 'system', detail: { groups: chain.launchPlan.groups.length } })
      await this.launchCluster({ chainId: chain.chainId })
      mark({ status: 'launched', at: new Date().toISOString() })
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`could not launch chain ${chain.chainId} by itself: ${message}`)
      // GitHub #124 1.6: nobody waits for this promise: a record that cannot be written now must not reject it.
      try {
        mark({ status: 'failed', at: new Date().toISOString(), message: message.slice(0, 500) })
        this.record(store, chain.chainId, { kind: 'cluster.auto-launch-failed', actor: 'system', detail: { message: message.slice(0, 500) } })
      } catch (writeError) {
        this.warn(`could not record the failed launch of ${chain.chainId}: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
      }
      this.notice(chain.chainId, 'launch', {})
      return false
    } finally {
      this.autoLaunching.delete(chain.chainId)
      this.statusCache = null
    }
  },

  /**
   * GitHub #82 C8: the workers a launch of this plan opened before it was interrupted (relayd stopped mid-launch):
   * their features are theirs, not delegated elsewhere; the next launch keeps them.
   * @param {object} chain - chain record.
   * @returns {Set<string>} their session ids.
   */
  partiallyOpened(chain) {
    const opened = (chain?.launchPlan?.partial ?? []).filter(result => result?.launched === true && typeof result.sessionId === 'string').map(result => result.sessionId)
    // Review of 1.15.0 (M23): the session an interrupted opening made is that opening's; the launch takes it over or closes it.
    const opening = (chain?.launchPlan?.partial ?? []).map(result => result?.opening?.sessionId).filter(id => typeof id === 'string')
    return new Set([...opened, ...opening])
  },

  /**
   * Open the sessions of a proposed launch plan. The panel, `/relay launch` and `maybeAutoLaunch` call this;
   * there is deliberately no tool for it.
   * Every group gets a worker; a `worktree` group's worker runs in its own git worktree (codex-relay).
   * One group failing does not stop the others, and its features stay with the planning session.
   * @param {{ chainId: string, groups?: Array<object> }} input - chain, and the plan as the human edited it.
   * @returns {Promise<{ chainId: string, status: string, results: Array<object> }>} what happened to each group.
   */
  async launchCluster({ chainId, groups, seen }) {
    const { chain, store } = this.findChain(chainId)
    if (chain.status !== 'planning') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; only a planning chain can be launched`)
    }
    const input = Array.isArray(groups) ? groups : undefined
    // GitHub #82 H8: the stored plan launched is the one the pane showed (each group's features, in order).
    if (input === undefined && typeof seen === 'string' && seen !== JSON.stringify((chain.launchPlan?.groups ?? []).map(group => group.features ?? []))) throw new RelayError(RELAY_CODES.invalid, `the launch plan of ${chain.chainId} changed since it was shown; look again before deciding`)
    const [issue] = this.launchIssues(chain, store, input)
    if (issue !== undefined) throw new RelayError(issue.code === 'not-loaded' ? RELAY_CODES.notFound : RELAY_CODES.invalid, issue.message)
    const dirty = await this.worktreeLaunchIssue(chain, store, input)
    if (dirty !== undefined) throw new RelayError(RELAY_CODES.invalid, dirty.message)
    // GitHub #82 C12: checked again after the wait above, which another launch (the auto launch, the panel) may have used.
    if (this.busyChains.has(chain.chainId)) throw new RelayError(RELAY_CODES.busy, `chain ${chain.chainId} is busy; retry in a moment${this.busyChains.heldNote(chain.chainId)}`)
    if (store.readChain(chain.chainId)?.status !== 'planning') throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} was launched meanwhile`)
    // A blocker mirrored from a goal that no longer blocks is stale; clear it before going on.
    if (chain.blocker !== null && chain.blocker !== undefined && this.effectiveLaunchBlocker(chain) === null) {
      this.recordBlocker(store, chain.chainId, null)
    }
    const head = this.ctx.get('agents').get(chain.currentSessionId)
    const document = store.readFeatures(chain.chainId)
    const opened = this.partiallyOpened(chain)
    const plan = this.validateClusterGroups(document, input ?? chain.launchPlan.groups, opened)
    const conflicts = clusterConflicts(document, plan, chain.cwd)
    const snapshot = document.features.map(({ id, title }) => ({ id, title }))

    this.busyChains.add(chain.chainId)
    try {
      const results = []
      // GitHub #82 C8: each group's result is written as it opens, so a launch cut short is not opened twice.
      const keep = () => store.update(chain.chainId, record => { if (record.launchPlan != null) record.launchPlan = { ...record.launchPlan, partial: [...(record.launchPlan.partial ?? []).filter(old => !results.some(item => item.id === old.id)), ...results] } })
      const earlier = (chain.launchPlan?.partial ?? []).filter(result => result?.launched === true && opened.has(result.sessionId))
      for (const group of plan) {
        const before = earlier.find(result => result.id === group.id && group.features.every(id => document.features.find(feature => feature.id === id)?.assignedSessionId === result.sessionId))
        if (before !== undefined) {
          results.push(before)
          continue
        }
        // A worker must not start on work whose foundation does not exist yet.
        const waitsFor = this.unmetDependencies(store.readFeatures(chain.chainId), group)
        if (waitsFor.length > 0) {
          results.push({ id: group.id, launched: false, waiting: true, waitsFor, reason: `waits for ${waitsFor.join(', ')} to pass` })
          continue
        }
        try {
          // Review of 1.15.0 (M23): where the worktree goes is written before git makes it, and taken over after a stop.
          const prior = (chain.launchPlan?.partial ?? []).find(result => result?.id === group.id && result.opening !== undefined)?.opening
          const mark = opening => store.update(chain.chainId, record => { if (record.launchPlan != null) record.launchPlan = { ...record.launchPlan, partial: [...(record.launchPlan.partial ?? []).filter(old => old?.id !== group.id), ...(opening === null ? [] : [{ id: group.id, launched: false, opening }])] } })
          results.push(await this.openClusterGroup(chain, store, head, group, results, { prior, mark }))
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          // GitHub #85: every session place taken: the group waits and opens once one frees (groupSlotRetry).
          // GitHub #86: a workspace changed since the launch check (another launch, a session): it waits for a commit;
          // the launch notice tells the head.
          results.push(error?.code === 'space_wait' ? this.spaceWaitingGroup(chain,store,group,reason)
            : isSlotRefusal(error) ? this.slotWaitingGroup(chain, store, group, reason)
            : error?.code === 'workspace_dirty' ? this.cleanWaitingGroup(chain, store, undefined, group, error)
              : { id: group.id, launched: false, reason })
        }
        keep()
      }
      if (results.some(retriesByItself)) this.scheduleGroupSlotRetry(chain.chainId)
      // codex-relay: worktree groups open too, so every group counts here (upstream skipped them).
      const failed = results.filter(result => !result.launched && !result.waiting)
      const openable = results.filter(result => !result.waiting)
      if (openable.length > 0 && failed.length === openable.length) {
        throw new RelayError(RELAY_CODES.io, `no cluster group could be launched: ${failed[0].reason}`)
      }
      const launchedAt = new Date().toISOString()
      // A session reused from a finished chain still carries its previous completed goal;
      // native goals.create may replace a complete goal, and without a fresh one the new
      // head has no automatic continuation. Active/paused/blocked goals stay untouched.
    this.releaseStalePluginGoal(store, chain.chainId, head)
    const existingHeadGoal = this.goalOf(head)
    const headGoalId = (existingHeadGoal === undefined || existingHeadGoal.phase === 'complete')
      ? this.createChainGoal(chain, store, head)
      : undefined
      // The list that was validated is frozen with the state flip, not while planning and not before the groups opened:
      // a launch that opened nothing must leave the list editable. The sessions exist by now, so a fingerprint
      // that cannot be written only warns.
      try {
        // Passes written by hand while planning are claims; they go back to false before the seal.
        const planned = store.readFeatures(chain.chainId)
        if (planned !== undefined) this.resetUnverifiedPasses(chain, store, planned)
        this.fingerprints.set(chain.chainId, snapshot)
        this.guard.arm(chain.chainId, store)
      } catch (error) {
        this.warn(`could not freeze the feature list of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.record(store, chain.chainId, { kind: 'features.frozen', actor: 'host', detail: { features: snapshot.length } })
      store.update(chain.chainId, record => {
        record.status = 'active'
        record.launchedAt = launchedAt
        const { partial: _partial, ...launchPlan } = record.launchPlan ?? {}
        record.launchPlan = { ...launchPlan, groups: plan, conflicts, results, launchedAt }
        record.lastError = failed.length === 0 ? null : `cluster groups not launched: ${failed.map(result => result.id).join(', ')}`
        const entry = record.sessions.find(session => session.sessionId === head.id)
        if (entry !== undefined && typeof headGoalId === 'string') {
          entry.goalId = headGoalId
          entry.goalSeeded = true
        }
      })
      const settled = store.readChain(chain.chainId)
      if (settled !== undefined) this.remember(settled, store)
      this.record(store, chain.chainId, { kind: 'cluster.launched', actor: 'host', detail: { results } })

      // What the planning session still owns, and why, so it does not wait for workers that were never opened.
      const after = store.readFeatures(chain.chainId)
      const kept = (after?.features ?? [])
        .filter(feature => !feature.passes && (typeof feature.assignedSessionId !== 'string' || feature.assignedSessionId.length === 0))
        .filter(feature => {
          // A waiting group's features are not the planning session's: the group opens by itself later.
          const group = plan.find(candidate => candidate.features.includes(feature.id))
          return results.find(item => item.id === group?.id)?.waiting !== true
        })
        .map(feature => {
          const group = plan.find(candidate => candidate.features.includes(feature.id))
          const result = group === undefined ? undefined : results.find(item => item.id === group.id)
          return { id: feature.id, why: result === undefined ? 'it is in no group' : `group ${result.id} was not launched: ${result.reason}` }
        })
      try {
        this.notifyAgent(head, renderClusterLaunchedNotice({
          chainId: chain.chainId,
          truthDir: join(store.truthDir, chain.chainId),
          groups: plan.map(group => ({ ...group, ...results.find(result => result.id === group.id) })),
          kept,
        }))
      } catch (error) {
        this.warn(`could not queue the cluster launch notice: ${error instanceof Error ? error.message : String(error)}`)
      }
      return { chainId: chain.chainId, status: 'active', results }
    } finally {
      this.busyChains.delete(chain.chainId)
    }
  },

  /**
   * Start `launchWaitingGroups` in the background when a cluster chain has waiting groups.
   * The cheap check comes first so other chains pay nothing; the caller never waits for the result.
   * @param {object|undefined} chain - chain record.
   * @returns {void}
   */
  releaseWaitingGroups(chain) {
    if (chain?.mode !== 'cluster' || !Array.isArray(chain.launchPlan?.results)
      || !chain.launchPlan.results.some(result => result.waiting === true)) return
    void this.launchWaitingGroups(chain.chainId).catch(error => {
      this.warn(`could not release the waiting groups of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    })
  },

  /**
   * Feature ids a launch group is still waiting for.
   * A dependency in the same group runs in order and does not count; any other dependency must pass first.
   * A dependency that is not in features.json counts as unmet.
   * @param {{ features: Array<object> }|undefined} document - normalized features.
   * @param {{ features: Array<string> }} group - the launch group.
   * @returns {Array<string>} unmet dependency ids, without repeats.
   */
  unmetDependencies(document, group) {
    const byId = new Map((document?.features ?? []).map(feature => [feature.id, feature]))
    const own = new Set(group.features)
    const unmet = []
    for (const id of group.features) {
      for (const dependency of byId.get(id)?.dependsOn ?? []) {
        if (own.has(dependency) || unmet.includes(dependency)) continue
        if (byId.get(dependency)?.passes !== true) unmet.push(dependency)
      }
    }
    return unmet
  },

  /**
   * GitHub #88: the files a worktree group starts from: those of its features and of the features outside it they
   * depend on. Uncommitted changes elsewhere stay in the workspace and are merged later; changes here would be
   * missing from the group's copy.
   * @param {object} document - features.json.
   * @param {{ features: Array<string> }} group - the group.
   * @returns {Array<string>|undefined} path prefixes, or undefined when one of those features names no files.
   */
  groupPaths(document, group) {
    const byId = new Map((document?.features ?? []).map(feature => [feature.id, feature]))
    const ids = new Set(group.features)
    for (const id of group.features) for (const dependency of byId.get(id)?.dependsOn ?? []) ids.add(dependency)
    const features = [...ids].map(id => byId.get(id))
    if (features.some(feature => !Array.isArray(feature?.files) || feature.files.length === 0)) return undefined
    return features.flatMap(feature => feature.files)
  },

  /**
   * Open one cluster group: select its features, create the worker, and give it a goal.
   * Used by the launch and by the later release of a waiting group. Throws when the worker cannot be opened.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} head - the live planning session, the worker's parent.
   * @param {{ id: string, title: string, reason: string, features: Array<string> }} group - the group.
   * @param {object[]} [results] - groups already opened or queued in this launch.
   * @param {{ prior?: object, mark?: (opening: object|null) => void }} [opening] - M23: the opening record a stopped
   *   host left (`resumeOpening`), and how to write it (before `git worktree add`, with the worktree, with the session).
   * @returns {Promise<{ id: string, launched: true, sessionId: string }>} the result entry.
   */
  async openClusterGroup(chain, store, head, group, results = [], { prior, mark } = {}) {
    // Review of 1.15.0 (M23): an opening a stopped host left half done is taken over, not refused.
    let resumed = {}
    if (prior?.path !== undefined) {
      resumed = await this.resumeOpening(chain, store, group, prior)
      if (resumed.result !== undefined) return resumed.result
    }
    const current = store.readFeatures(chain.chainId)
    const selected = group.features.map(id => current?.features.find(feature => feature.id === id))
    if (selected.some(feature => feature === undefined)) {
      throw new RelayError(RELAY_CODES.invalid, `group ${group.id} names a feature that is no longer in features.json`)
    }
    const taken = selected.find(feature => feature.passes || (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0))
    if (taken !== undefined) {
      throw new RelayError(RELAY_CODES.invalid, `feature ${taken.id} of group ${group.id} already passes or is already delegated`)
    }
    // GitHub #85: no place for its session: the group waits, and no worktree is made only to be removed again.
    // M23: a worktree taken over is there already: a refused session removes it below.
    const full = resumed.tree !== undefined ? null : this.capacityRefusal?.() ?? this.ctx.get('sessionController')?.capacityRefusal?.() ?? null
    if (full !== null) throw new Error(full)
    // codex-relay: a worktree group works on its own branch; the session's cwd is that worktree.
    let tree = resumed.tree
    if (group.isolation === 'worktree' && tree === undefined) {
      const {worktreeRoot} = this.config
      const pathsToCheck=clusterDisks(this.config,chain.cwd,worktreeRoot||chain.cwd)
      const preflight=(common,root)=>{
        const warning=diskGuard(this.config,{...pathsToCheck,common,tree:worktreeRoot||root})
        if(warning)throw Object.assign(Error(warning),{code:'space_wait'})
      }
      {
        const sessions = store.readChain(chain.chainId).sessions
        const active = results.filter(r=>r.worktree && sessions.some(s=>s.sessionId===r.sessionId && !s.retiredAt)).length
        const plan = await storagePlan(this.config,active,chain.cwd).catch(()=>{throw Object.assign(Error('容量未知，请检查磁盘'),{code:'space_wait'})})
        if (!plan.available) {
          const reason = active >= this.config.worktreeConcurrency
            ? '已达独立工作树并发上限'
            : '磁盘空间不足，保留 '+plan.reserve+' GiB，每组预算 '+plan.budget+' GiB'
          throw Object.assign(new Error(reason+'，等待自动重试'),{code:'space_wait'})
        }
      }
      const paths = this.groupPaths(current, group)
      try {
        this.assertChainWritable(chain.chainId)
        tree = await createGroupWorktree({ preflight, opening: opening => { prior = { ...opening, at: new Date().toISOString() }; mark?.(prior) }, worktreeRoot, cwd: chain.cwd, chainId: chain.chainId, groupId: group.id, ignore: store.truthDir, counts: paths === undefined ? undefined : path => touchesPrefixes(path, paths), symlinkDirectories: parseWorktreePathList(this.config.worktreeSymlinkDirectories), sparsePaths: parseWorktreePathList(this.config.worktreeSparsePaths) })
      } catch (error) {
        if (prior !== undefined) this.dropOpening(mark)
        // GitHub #88: a verify command of this chain may be changing files for a while (a mutation check): the
        // group waits for it to finish instead of asking for a commit.
        if (error?.code === 'workspace_dirty' && (this.commandsRunning.get(resolve(chain.cwd)) ?? 0) > 0) error.duringVerify = true
        throw error
      }
      this.record(store, chain.chainId, { kind: 'cluster.worktree-created', actor: 'host', detail: { id: group.id, path: tree.path, branch: tree.branch, base: tree.base, ...(tree.linked?.length > 0 ? { linked: tree.linked } : {}), ...(tree.included?.copied > 0 || tree.included?.skipped > 0 ? { included: tree.included } : {}) } })
      prior = { ...prior, tree: { path: tree.path, branch: tree.branch, sessionCwd: tree.sessionCwd, base: tree.base, common: tree.common } }
      mark?.(prior)
    }
    let worker
    try {
      if(tree)await checkNewCheckout(tree)
      worker = await this.spawnWorker(chain, store, head, selected, {
        note: `Cluster group ${group.id}: ${group.title}. ${group.reason}`,
        actor: 'host',
        cluster: true, group,
        ...(tree === undefined ? {} : { cwd: tree.sessionCwd, worktree: tree }),
        ...(tree === undefined || mark === undefined ? {} : { created: sessionId => mark({ ...prior, sessionId }) }),
      })
    } catch (error) {
      if (tree !== undefined) {
        await removeGroupWorktree({ cwd: chain.cwd, path: tree.path, branch: tree.branch })
        this.dropOpening(mark)
      }
      throw error
    }
    this.endSlotWait(`${chain.chainId}\ngroup\n${group.id}`)
    return {
      id: group.id,
      launched: true,
      sessionId: worker.sessionId,
      ...(tree === undefined ? {} : { worktree: { path: tree.path, branch: tree.branch, sessionCwd: tree.sessionCwd, base: tree.base, common:tree.common } }),
    }
  },

  /** @private M23: forget a group's opening record; a write that fails now leaves it for the next try. */
  dropOpening(mark) {
    try { mark?.(null) } catch (error) { this.warn(`could not clear an opening record: ${error instanceof Error ? error.message : String(error)}`) }
  },

  /**
   * Review of 1.15.0 (M23): take over a group opening a host that stopped left half done (`prior`, recorded before
   * `git worktree add`, then with the worktree, then with the session). A session that got its brief keeps the group
   * (`result`); one that did not is closed and its features released. A worktree git finished is used again (`tree`);
   * what an unfinished add left is removed, and the group opens afresh (`{}`).
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {{ id: string, features: Array<string> }} group - the group.
   * @param {{ path: string, branch: string, base?: string, tree?: object, sessionId?: string }} prior - the opening record.
   * @returns {Promise<{ result?: object, tree?: object }>} what is taken over.
   */
  async resumeOpening(chain, store, group, prior) {
    const { path, branch } = prior
    const checkedOut = existsSync(join(path, '.git')) && await worktreeBranch(path).catch(() => null) === branch
    const tree = checkedOut && prior.tree?.path === path ? prior.tree : undefined
    const sessionId = typeof prior.sessionId === 'string' ? prior.sessionId : undefined
    if (sessionId !== undefined) {
      const entry = store.readChain(chain.chainId)?.sessions.find(session => session.sessionId === sessionId && !session.retiredAt)
      const owns = group.features.every(id => store.readFeatures(chain.chainId)?.features.find(feature => feature.id === id)?.assignedSessionId === sessionId)
      const briefed = store.readAudit(chain.chainId, 5000).some(record => record.kind === 'delegation.created' && record.detail?.childSessionId === sessionId)
      if (tree !== undefined && entry !== undefined && owns && briefed) {
        this.record(store, chain.chainId, { kind: 'cluster.group-resumed', actor: 'host', detail: { id: group.id, sessionId, path, took: 'session' } })
        return { result: { id: group.id, launched: true, sessionId, worktree: tree } }
      }
      // Never briefed: closed and released as spawnWorker's own failure does.
      await this.closeOpenedSession(sessionId)
      const mine = (store.readFeatures(chain.chainId)?.features ?? []).filter(feature => feature.assignedSessionId === sessionId).map(feature => ({ id: feature.id, assignedSessionId: null }))
      if (mine.length > 0) store.patchFeatures(chain.chainId, mine)
      store.update(chain.chainId, record => { record.sessions = record.sessions.filter(session => session.sessionId !== sessionId) })
      this.members.delete(sessionId)
    }
    if (tree !== undefined) {
      this.record(store, chain.chainId, { kind: 'cluster.group-resumed', actor: 'host', detail: { id: group.id, path, took: 'worktree', ...(sessionId === undefined ? {} : { closed: sessionId }) } })
      return { tree }
    }
    // git worktree add may not have finished: the folder and the branch were made for this opening and hold nothing else.
    if (existsSync(path) || await branchTip(chain.cwd, branch) !== null) {
      const own = typeof prior.base === 'string' && await branchTip(chain.cwd, branch) !== null ? await branchCommitCount({ cwd: chain.cwd, base: prior.base, branch }) : 0
      if (own > 0) throw new Error(`the branch ${branch} of group ${group.id}'s interrupted opening has commits of its own; merge or delete it, then reopen the group`)
      await removeGroupWorktree({ cwd: chain.cwd, path, branch })
      this.record(store, chain.chainId, { kind: 'cluster.group-resumed', actor: 'host', detail: { id: group.id, path, took: 'nothing', removed: true } })
    }
    return {}
  },

  /**
   * Merge a worktree group's branch into the chain workspace once all its features pass (spec §7.4).
   * The panel's merge button, or a finish whose only blocker is unmerged groups (mergePassedGroups). `git merge --no-ff`; a conflict is never resolved here:
   * the merge is aborted so the workspace is untouched, a `decision` blocker is recorded, and the planning
   * session is told to settle it. After a clean merge the group's verify commands run again in the workspace,
   * because the pass was proven on the branch, not on the merged tree; a failing one reopens its feature.
   * @param {{ chainId: string, groupId: string }} input - chain and group id (G1...).
   * @returns {Promise<object>} `{ merged: true, commit, verify }` or `{ merged: false, conflict: true, files }`; throws when the merge was refused with nothing changed.
   */
  async mergeGroup({ chainId, groupId, upkeep = true }) {
    const { chain, store } = this.findChain(chainId)
    const plan = chain.launchPlan
    const group = Array.isArray(plan?.groups) ? plan.groups.find(candidate => candidate.id === groupId) : undefined
    const index = Array.isArray(plan?.results) ? plan.results.findIndex(item => item.id === groupId) : -1
    const result = index < 0 ? undefined : plan.results[index]
    if (group === undefined || group.isolation !== 'worktree') throw new RelayError(RELAY_CODES.invalid, `group ${groupId} is not a worktree group of chain ${chain.chainId}`)
    if (result?.launched !== true || typeof result.worktree?.path !== 'string') throw new RelayError(RELAY_CODES.invalid, `group ${groupId} has no worktree: it was not launched`)
    if (result.merge?.status === 'merged') throw new RelayError(RELAY_CODES.invalid, `group ${groupId} is already merged`)
    if (chain.status !== 'active' && chain.status !== 'paused') {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; a group is merged while the chain is active or paused`)
    }
    const document = store.readFeatures(chain.chainId)
    const open = group.features.filter(id => document?.features.find(feature => feature.id === id)?.passes !== true)
    if (open.length > 0) throw new RelayError(RELAY_CODES.invalid, `group ${groupId} cannot be merged yet: ${open.join(', ')} not passing`)
    // K21: a handoff, a worker opening or a merged group's cleanup holds the chain for seconds; the press waits for
    // it (up to MERGE_WAIT_MS) instead of asking the person to press again and again.
    const waitUntil = Date.now() + MERGE_WAIT_MS
    while (this.busyChains.has(chain.chainId) && Date.now() < waitUntil) await new Promise(resolve => setTimeout(resolve, 250))
    if (this.busyChains.has(chain.chainId)) throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is busy; retry in a moment${this.busyChains.heldNote(chain.chainId)}`)
    // K21: what held the chain may have merged this group meanwhile.
    if (store.readChain(chain.chainId)?.launchPlan?.results?.find(item => item.id === groupId)?.merge?.status === 'merged') {
      throw new RelayError(RELAY_CODES.invalid, `group ${groupId} is already merged`)
    }
    this.busyChains.add(chain.chainId, `merging group ${groupId}`)
    try {
      const { path, branch, base } = result.worktree
      // GitHub #124 2.7: in the workspace's turn of the verify queue: a merge changes files under a command that runs there.
      // And what let it be asked for is looked at again: a feature reopened, or a finish begun, while it waited.
      const { empty, before, outcome } = await this.runSerialized(chain.chainId, async () => {
        const status = store.readChain(chain.chainId)?.status
        if (status !== 'active' && status !== 'paused') throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${status}; a group is merged while the chain is active or paused`)
        const passing = new Set((store.readFeatures(chain.chainId)?.features ?? []).filter(feature => feature.passes === true).map(feature => feature.id))
        const reopened = group.features.filter(id => !passing.has(id))
        if (reopened.length > 0) throw new RelayError(RELAY_CODES.invalid, `group ${groupId} cannot be merged yet: ${reopened.join(', ')} not passing`)
        try {
          // K1: the merge takes the recorded branch; work the session committed on another branch, or on
          // no branch, would be left out while the group reads as merged and its worktree is removed.
          const current = await worktreeBranch(path)
          if (current === null) {
            throw new Error(`the worktree ${path} is not on a branch; the group's session must put its work on ${branch} and check it out there first`)
          }
          if (current !== branch) {
            throw new Error(`the worktree ${path} is on branch ${current}, not the group's branch ${branch}; the group's session must bring that work onto ${branch} (for example merge ${current} into it) and check ${branch} out there first`)
          }
          if (await worktreeIsDirty(path)) {
            throw new Error(`the worktree ${path} has uncommitted changes; the group's session must commit them on ${branch} first (a file that \`git diff\` there shows no change for differs only in line endings: \`git checkout -- <file>\` there drops that)`)
          }
          // claude-relay: an aborted merge may not restore uncommitted changes to the files it touches (L39:
          // changes to other files, such as a shared group's uncommitted work, do not hold the merge back).
          const inTheWay = await workspaceChangesInTheWay(chain.cwd, { branch, exclude: [this.config.truthDir] })
          if (inTheWay.staged.length > 0) {
            throw new Error(`the workspace has staged changes (${inTheWay.staged.join(', ')}); commit or unstage them before merging a group`)
          }
          if (inTheWay.overlapping.length > 0) {
            throw new Error(`the workspace has uncommitted changes to files the group's branch also changed (${inTheWay.overlapping.join(', ')}); commit or stash them before merging a group`)
          }
        } catch (error) {
          throw new RelayError(RELAY_CODES.invalid, error instanceof Error ? error.message : String(error))
        }
        // claude-relay: a clean worktree whose branch has no commit of its own changed nothing (its
        // features passed without code, or the work was done in the workspace): there is nothing to
        // merge, and the group must not hold the finish back for ever. Recorded as an empty merge.
        let empty
        try {
          empty = await branchCommitCount({ cwd: chain.cwd, base, branch }) === 0
        } catch (error) {
          throw new RelayError(RELAY_CODES.invalid, error instanceof Error ? error.message : String(error))
        }
        let before = null
        try { before = await headCommit(chain.cwd) } catch { /* no lockfile hint then */ }
        let outcome
        try {
          this.assertChainWritable(chain.chainId)
          outcome = empty
            ? { merged: true, commit: null }
            : await mergeGroupBranch({ cwd: chain.cwd, branch, message: `relay: merge group ${groupId} (${group.title}) of ${chain.chainId}` })
        } catch (error) {
          throw new RelayError(RELAY_CODES.io, error instanceof Error ? error.message : String(error))
        }
        return { empty, before, outcome }
      })
      const at = new Date().toISOString()
      const setMerge = (merge) => {
        store.update(chain.chainId, (record) => {
          const results = record.launchPlan.results.map(item => (item.id === groupId ? { ...item, merge } : item))
          record.launchPlan = { ...record.launchPlan, results }
        })
        const settled = store.readChain(chain.chainId)
        if (settled !== undefined) this.remember(settled, store)
      }
      if (!outcome.merged) {
        setMerge({ status: 'conflict', files: outcome.files, at })
        this.record(store, chain.chainId, { kind: 'cluster.merge-conflict', actor: 'host', detail: { id: groupId, branch, files: outcome.files } })
        let holder = null
        try { holder = await remoteHoldingBranch({ cwd: chain.cwd, branch }) } catch { /* the plain hint still holds */ }
        // K46 (GitHub #16): the group's work is already on the branch the workspace follows, which it is behind.
        const settle = holder === null
          ? `merge ${branch} in the workspace by hand (git merge) and resolve the files, then commit: the plugin records the group as merged, clears this blocker and re-runs the group's verify commands (at once once the session is idle, or at relay_finish).`
          : `${holder} already holds this group's work and the workspace is behind it: merge ${holder} into the workspace (on these files take ${holder}'s side), and the group counts as merged once its work is in the workspace; otherwise merge ${branch} by hand and resolve the files, then commit.`
        const action = `${MERGE_CONFLICT_PREFIX} group ${groupId} (branch ${branch}) conflicts with the workspace in ${outcome.files.join(', ')}. The merge was aborted and nothing changed. The planning session settles it: ${settle}`
        this.recordBlocker(store, chain.chainId, { kind: 'decision', who: 'model', action })
        this.record(store, chain.chainId, { kind: 'blocker.set', actor: 'host', detail: { kind: 'decision', action } })
        const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
        try {
          this.notifyAgent(head, action)
        } catch (error) {
          this.warn(`could not queue the merge conflict notice: ${error instanceof Error ? error.message : String(error)}`)
        }
        return { chainId: chain.chainId, groupId, merged: false, conflict: true, files: outcome.files }
      }
      setMerge({ status: 'merged', commit: outcome.commit, at, ...(empty ? { empty: true } : {}) })
      // GitHub #79: the group added dependencies: the workspace needs them installed before its commands run again.
      let lockfiles = []
      if (!empty && before !== null) {
        try { lockfiles = (await committedBetween({ cwd: chain.cwd, from: before, to: 'HEAD' })).filter(file => LOCKFILES.has(file.split('/').pop())) } catch { /* no hint */ }
      }
      this.record(store, chain.chainId, { kind: 'cluster.merged', actor: 'host', detail: { id: groupId, branch, commit: outcome.commit, ...(empty ? { empty: true } : {}), ...(lockfiles.length > 0 ? { lockfiles } : {}) } })
      if (lockfiles.length > 0) {
        const note = `group ${groupId} changed ${lockfiles.join(', ')}: install the dependencies in the workspace (pnpm install, npm ci, ...) before its commands run again; a "Cannot find module" from them is that, not the code`
        store.appendProgress(chain.chainId, `- [${at}] ${note}\n`)
        const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
        try {
          this.notifyAgent(head, `<relay_dependencies_changed>\nChain ${chain.chainId}: ${note}.\n</relay_dependencies_changed>`)
        } catch (error) {
          this.warn(`could not tell ${chain.currentSessionId} the dependencies changed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (typeof chain.blocker?.action === 'string' && chain.blocker.action.startsWith(MERGE_CONFLICT_PREFIX)) {
        this.recordBlocker(store, chain.chainId, null)
        this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'host', detail: { kind: 'decision', action: chain.blocker.action } })
      }
      // codex-relay #8: with the features this merge may have broken; not in a finish, whose final run runs them all.
      // Review of 1.15.0 (H04): the merge is made by now; a check after it that throws does not report it as failed.
      let verify
      try {
        verify = await this.reverifyGroup(store.readChain(chain.chainId) ?? chain, store, group, { others: upkeep === true })
      } catch (error) {
        const message = `the check after the merge could not run: ${error instanceof Error ? error.message : String(error)}; the merge itself went through, and the finish runs every command again`
        this.warn(`group ${groupId} of ${chain.chainId}: ${message}`)
        verify = { ok: false, failed: [], skipped: [], unjudged: [], error: message }
      }
      // #116 9.3 (GitHub #119): a check that spans the repository (a guard over every file) is no feature's verify: the
      // upkeep commands run after a merge too; not for the merges a finish makes, whose final run checks everything.
      if (upkeep) void this.runUpkeep(chain.chainId, (store.readChain(chain.chainId) ?? chain).currentSessionId, { after: `merging group ${groupId}` })
      if (verify.ok) await this.settleMergedGroups(store.readChain(chain.chainId) ?? chain, store)
      if (chain.mode === 'cluster') void this.probeClusterConflicts(chain.chainId)
      return { chainId: chain.chainId, groupId, merged: true, commit: outcome.commit, verify }
    } finally {
      this.busyChains.delete(chain.chainId)
    }
  },

  /**
   * GitHub #124 2.5: a merged group whose worker went on in its worktree, on a feature the check after the merge
   * reopened, counts as not merged once its branch has commits the workspace lacks: its features are judged in the
   * worktree, where the fix is, and the group is merged again.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} result - its entry in launchPlan.results.
   * @returns {Promise<void>}
   */
  async reopenMergedGroup(chain, store, result) {
    const { branch, base, path } = result.worktree
    const commits = await branchCommitCount({ cwd: chain.cwd, base: result.merge.tip ?? result.merge.commit ?? base, branch, outside: 'HEAD' })
    // What it has not committed is judged in its worktree too, and is not in the workspace either.
    const uncommitted = commits === 0 && existsSync(join(path, '.git')) && await worktreeIsDirty(path)
    if (commits === 0 && !uncommitted) return
    store.update(chain.chainId, (record) => {
      record.launchPlan = { ...record.launchPlan, results: record.launchPlan.results.map(({ merge, ...item }) => (item.id === result.id || merge === undefined ? item : { ...item, merge })) }
    })
    this.record(store, chain.chainId, { kind: 'cluster.merge-reopened', actor: 'host', detail: { id: result.id, branch, commits, ...(uncommitted ? { uncommitted } : {}) } })
  },

  /**
   * A finish whose only blocker is unmerged worktree groups merges each group whose features all pass, one at a time.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {Promise<string[]>} why a group was not merged, one sentence each; empty when every one was.
   */
  async mergePassedGroups(chain, store) {
    const document = store.readFeatures(chain.chainId)
    const groups = Array.isArray(chain.launchPlan?.groups) ? chain.launchPlan.groups : []
    const failures = []
    for (const result of Array.isArray(chain.launchPlan?.results) ? chain.launchPlan.results : []) {
      if (result.launched !== true || typeof result.worktree?.path !== 'string' || result.merge?.status === 'merged') continue
      const group = groups.find(candidate => candidate.id === result.id)
      if (group === undefined || group.features.some(id => document?.features.find(feature => feature.id === id)?.passes !== true)) continue
      try {
        const outcome = await this.mergeGroup({ chainId: chain.chainId, groupId: result.id, upkeep: false })
        if (!outcome.merged) {
          // The head settles the conflict first: merging more groups meanwhile would move the workspace under it.
          failures.push(`Group ${result.id} conflicts with the workspace in ${outcome.files.join(', ')}; the merge was aborted (see the blocker), and no further group was merged.`)
          break
        }
      } catch (error) {
        failures.push(`Group ${result.id} was not merged: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return failures
  },

  /**
   * GitHub #123: the launched worktree groups, not merged yet, that hold a feature this one depends on: its code is on
   * their branches, not in the workspace.
   * @param {object} chain - chain record.
   * @param {{ dependsOn?: Array<string> }} feature - the feature.
   * @returns {Array<object>} their entries in launchPlan.results.
   */
  unmergedGroupsOf(chain, feature) {
    // A group's own feature, one its worker gave back too, is worked in its worktree: the merge waits for it, not it for the merge.
    if ((chain.launchPlan?.groups ?? []).some(group => group.features?.includes(feature.id))) return []
    const needs = new Set(feature.dependsOn ?? [])
    return (chain.launchPlan?.results ?? []).filter(result => result.launched === true && typeof result.worktree?.path === 'string' && result.merge?.status !== 'merged'
      && (chain.launchPlan.groups?.find(group => group.id === result.id)?.features ?? []).some(id => needs.has(id)))
  },

  /**
   * GitHub #123: a feature of no group that depends on worktree groups (a user journey across them) cannot be worked
   * before their branches are merged, and the finish that merges them waits for it to pass. So once everything it
   * depends on passes, those groups are merged as a finish would: every feature of theirs passes and none is still
   * under review (a rework belongs in the worktree). A conflict is a blocker already (mergeGroup). Never rejects.
   * Review of 1.15.0 (H04 3): asked for when the last of them passes (relay_checkpoint) or its review ends, not only when
   * the head goes idle: a head whose goal starts its next round within milliseconds never let the idle path get this far.
   * The head's goal is paused while the plugin runs git and resumed after; the head is told the groups are merged.
   * @param {string} chainId - chain identity.
   * @returns {Promise<void>}
   */
  async mergeForDependents(chainId) {
    if (this.config.autoMergeOnFinish === false) return
    // H04 3: asked again while one runs (another pass came in meanwhile): it runs once more after, so that pass is not lost.
    if (this.dependentMerges.has(chainId)) {
      this.dependentMergesAgain.add(chainId)
      return
    }
    this.dependentMerges.add(chainId)
    let store
    let paused = false
    try {
      const found = this.findChain(chainId)
      const { chain } = found
      store = found.store
      if (chain.mode !== 'cluster' || chain.status !== 'active') return
      const groups = chain.launchPlan?.groups ?? []
      const grouped = new Set(groups.flatMap(group => group.features))
      const ready = () => {
        const features = store.readFeatures(chainId)?.features ?? []
        const settled = new Set(features.filter(feature => feature.passes === true && !this.featureReviewPending.has(`${chainId}\n${feature.id}`)).map(feature => feature.id))
        return { settled, features: features.filter(feature => feature.passes !== true && !grouped.has(feature.id) && feature.dependsOn?.length > 0 && feature.dependsOn.every(id => settled.has(id))) }
      }
      const { settled, features } = ready()
      const due = new Set(features.flatMap(feature => this.unmergedGroupsOf(chain, feature)).filter(result => result.merge?.status !== 'conflict').map(result => result.id))
      const ripe = [...due].filter(id => groups.find(group => group.id === id).features.every(feature => settled.has(feature)))
      if (ripe.length === 0) return
      // H04 3: a round the goal starts meanwhile would work on a workspace about to move under it.
      paused = this.pauseHeadGoalForBlock(chain, store, 'merge')
      const merged = []
      let stuck
      for (const id of ripe) {
        try {
          // A conflict: the head settles it first; another merge meanwhile would move the workspace under it.
          if (!(await this.mergeGroup({ chainId, groupId: id })).merged) break
          merged.push(id)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          // Another operation holds the chain: nothing for the head to clear, tried again soon. H04 3: by this call itself,
          // not by the head's next idle evaluation, which a head kept busy by its goal never finishes.
          if (this.busyChains.has(chainId)) setTimeout(() => { void this.mergeForDependents(chainId) }, 30_000).unref?.()
          else stuck = `${id}: ${reason}`
          break
        }
      }
      // P22: through the M19 guard, so a head a person stopped is not woken by it.
      const say = text => this.notifySession(store.readChain(chainId)?.currentSessionId, text)
      if (stuck !== undefined && this.dependentMergeSaid.get(chainId) !== stuck) {
        this.dependentMergeSaid.set(chainId, stuck)
        say(renderGroupsNotMergedNotice({ chainId, reason: stuck, features }))
      }
      if (merged.length === 0) return
      // The merged code was verified again: a feature it reopened holds its dependents back once more.
      const now = store.readChain(chainId) ?? chain
      const open = ready().features.filter(feature => this.unmergedGroupsOf(now, feature).length === 0)
      if (open.length > 0) say(renderGroupsMergedNotice({ chainId, groups: merged, features: open }))
    } catch (error) {
      this.warn(`could not merge the groups a feature of ${chainId} depends on: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (paused) {
        const current = store.readChain(chainId)
        // A conflict's blocker keeps it paused: the human's resume releases it.
        if (current?.status === 'active' && (current.blocker === null || current.blocker === undefined)) this.releasePausedGoal(current, store, 'system')
      }
      this.dependentMerges.delete(chainId)
      if (this.dependentMergesAgain.delete(chainId)) void this.mergeForDependents(chainId)
    }
  },

  /**
   * K26: record as merged the worktree groups whose branch is already part of the workspace's HEAD (merged by hand
   * with git), when their features pass and their worktree, if still there, is clean on the group's branch. Not while
   * another operation holds the chain. The finish that asks re-runs every verify command in the workspace after.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {Promise<number>} how many groups were recorded as merged.
   */
  async adoptMergedBranches(chain, store, { recheck = true } = {}) {
    if (this.busyChains.has(chain.chainId)) return 0
    const document = store.readFeatures(chain.chainId)
    const groups = Array.isArray(chain.launchPlan?.groups) ? chain.launchPlan.groups : []
    let adopted = 0
    for (const result of Array.isArray(chain.launchPlan?.results) ? chain.launchPlan.results : []) {
      if (result.launched !== true || typeof result.worktree?.path !== 'string' || result.merge?.status === 'merged') continue
      const group = groups.find(candidate => candidate.id === result.id)
      if (group === undefined || group.features.some(id => document?.features.find(feature => feature.id === id)?.passes !== true)) continue
      const { path, branch } = result.worktree
      try {
        // Review of 1.15.0 (M25): clean first, ancestry last. A branch with no commit yet is always in HEAD; asked the
        // other way round, a commit made between the two looks merged.
        if (existsSync(join(path, '.git')) && (await worktreeBranch(path) !== branch || await worktreeIsDirty(path))) continue
        let head = await branchInHead({ cwd: chain.cwd, branch })
        // K46 (GitHub #16): the branch's work may have reached HEAD rebased, as other commits.
        // GitHub #82 C2: its tip is kept then: the branch is not an ancestor of HEAD, so a later commit on it is told from
        // the tip, not from HEAD.
        let tip = null
        if (head === null && await branchContentIn({ cwd: chain.cwd, branch, target: 'HEAD' })) {
          head = await headCommit(chain.cwd)
          tip = await branchTip(chain.cwd, branch)
        }
        if (head === null) continue
        const at = new Date().toISOString()
        store.update(chain.chainId, (record) => {
          record.launchPlan = { ...record.launchPlan, results: record.launchPlan.results.map(item => (item.id === result.id ? { ...item, merge: { status: 'merged', commit: head, at, adopted: 'git', ...(tip === null ? {} : { tip }) } } : item)) }
        })
        this.record(store, chain.chainId, { kind: 'cluster.merged', actor: 'host', detail: { id: result.id, branch, commit: head, adopted: 'git' } })
        adopted += 1
        // GitHub #82 C6: merged by hand after a conflict: that conflict's blocker goes, and the group's verify runs in the
        // workspace now, as a merge from the panel runs it.
        const current = store.readChain(chain.chainId) ?? chain
        const conflicted = typeof current.blocker?.action === 'string' && current.blocker.action.startsWith(`${MERGE_CONFLICT_PREFIX} group ${result.id} `)
        if (conflicted) {
          this.recordBlocker(store, chain.chainId, null)
          this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'host', detail: { kind: 'decision', action: current.blocker.action } })
        }
        // #116 9.3 (GitHub #119): merged by hand, the group is checked in the workspace as a merge from the panel is, and the
        // upkeep commands run there; not during a finish, whose final run checks everything (a conflict's merge still is).
        if (conflicted || recheck) await this.reverifyGroup(store.readChain(chain.chainId) ?? chain, store, group, { others: true })
        if (recheck) void this.runUpkeep(chain.chainId, (store.readChain(chain.chainId) ?? chain).currentSessionId, { after: `group ${result.id} was merged by hand` })
      } catch (error) {
        this.warn(`could not check whether group ${result.id}'s branch ${branch} is merged: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (adopted > 0) {
      const settled = store.readChain(chain.chainId)
      if (settled !== undefined) this.remember(settled, store)
    }
    return adopted
  },

  /**
   * GitHub #113: record the groups merged with git (adoptMergedBranches) and clean up the merged ones
   * (settleMergedGroups), when the chain has any; nothing while another operation holds the chain.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {Promise<void>}
   */
  async lookAfterGroups(chain, store) {
    const open = result => result?.launched === true && typeof result.worktree?.path === 'string' && result.merge?.status !== 'merged'
    // #116 8.8: a branch said to be ahead is looked at again, so the notice goes once the workspace holds its commits.
    const uncleaned = result => result?.merge?.status === 'merged' && (result.merge.cleaned !== true || aheadSaid(result))
    if ((chain.launchPlan?.results ?? []).some(open)) await this.adoptMergedBranches(chain, store)
    await this.resumeReverify(chain, store)
    const now = store.readChain(chain.chainId) ?? chain
    if (!(now.launchPlan?.results ?? []).some(uncleaned) || this.busyChains.has(chain.chainId)) return
    this.busyChains.add(chain.chainId, 'cleaning up merged groups')
    try {
      await this.settleMergedGroups(now, store)
    } finally {
      this.busyChains.delete(chain.chainId)
    }
  },

  /**
   * GitHub #113: the finished chains whose merged groups still have a worktree (a worker still ran when the chain ended,
   * or the Host stopped first) are cleaned up: at plugin start and each hour.
   * @returns {Promise<void>}
   */
  async lookAfterFinishedChains() {
    let entries = []
    try { entries = this.chainIndex.entries() } catch { return }
    for (const entry of entries) {
      if (!existsSync(entry.truthDir)) continue
      try {
        const store = this.storeFor(entry.truthDir)
        const chain = store.readChain(entry.chainId)
        if (chain?.status !== 'done' || chain.mode !== 'cluster') continue
        if (!this.claims.claim(entry.chainId)) continue
        if (!(chain.launchPlan?.results ?? []).some(result => result?.merge?.status === 'merged' && (result.merge.cleaned !== true || aheadSaid(result)))) continue
        await this.lookAfterGroups(chain, store)
      } catch (error) {
        this.warn(`could not look after the groups of ${entry.chainId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  },

  /**
   * codex-relay (L8): look after the groups that were merged. A group whose branch has commits beyond the
   * merge point (its worker kept working) goes back to "not merged", so the panel offers the merge again and
   * the chain cannot finish without it. A merged group whose worker is no longer running has its worktree and
   * branch removed (`git worktree remove`, `git branch -d`: nothing unmerged or uncommitted is deleted).
   * Never throws from its git work (failures are warned): it runs when a worker goes idle and after a merge.
   * The returned pass can reject only when the chain record itself cannot be read.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * One pass per chain at a time: a call made while a pass runs waits for it, then runs its own pass on the
   * record as it is then (the caller may have committed since). Two passes at once both ran `git worktree remove`
   * on the same path, and the later one failed half way through the earlier one's removal (L33: a direct call
   * overlapping the idle path; the engine's own callers are kept apart by busyChains).
   * @returns {Promise<void>} settles when every merged group was looked at.
   */
  settleMergedGroups(chain, store) {
    const chainId = chain.chainId
    const previous = this.settlingChains.get(chainId) ?? Promise.resolve()
    const pass = previous.catch(() => {}).then(() => this.settleMergedGroupsOnce(store.readChain(chainId) ?? chain, store))
    const tail = pass.catch(() => {}).finally(() => { if (this.settlingChains.get(chainId) === tail) this.settlingChains.delete(chainId) })
    this.settlingChains.set(chainId, tail)
    return pass
  },

  /**
   * One pass of settleMergedGroups.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {Promise<void>} settles when every merged group was looked at.
   */
  async settleMergedGroupsOnce(chain, store) {
    const results = Array.isArray(chain.launchPlan?.results) ? chain.launchPlan.results : []
    for (const result of results) {
      // K39: a folder an earlier pass could not delete is tried again.
      if (result.merge?.cleaned === true && typeof result.merge.leftover === 'string') this.dropLeftover(chain.chainId, store, result.id, result.merge.leftover)
      // GitHub #82 C15: a branch `git branch -d` kept is still looked at: commits on it after the merge are said.
      const branchOnly = result.merge?.status === 'merged' && result.merge.cleaned === true && result.merge.branchKept === true && result.merge.branchGone !== true && typeof result.worktree?.branch === 'string'
      if (!branchOnly && (result.merge?.status !== 'merged' || result.merge.cleaned === true || typeof result.worktree?.path !== 'string')) continue
      const { path, branch, base } = result.worktree
      const setMerge = (merge) => {
        store.update(chain.chainId, (record) => {
          record.launchPlan = { ...record.launchPlan, results: record.launchPlan.results.map(item => {
            if (item.id !== result.id) return item
            const { merge: _old, ...rest } = item
            return merge === undefined ? rest : { ...rest, merge }
          }) }
        })
        const settled = store.readChain(chain.chainId)
        if (settled !== undefined) this.remember(settled, store)
      }
      try {
        let ahead
        try {
          // #116 8.8: only the commits the workspace's HEAD lacks (some may have been merged by hand since).
          ahead = await branchCommitCount({ cwd: chain.cwd, base: result.merge.tip ?? result.merge.commit ?? base, branch, outside: 'HEAD' })
        } catch (error) {
          if (!branchOnly) throw error
          // The kept branch was deleted since (or cannot be read): nothing left to look at; said once.
          setMerge({ ...result.merge, branchGone: true })
          this.record(store, chain.chainId, { kind: 'cluster.branch-gone', actor: 'host', detail: { id: result.id, branch, reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) } })
          continue
        }
        // #116 8.8: the workspace now holds every commit said to be left out (merged by hand): the notice is taken back.
        if (ahead === 0 && result.merge.branchAhead !== undefined) {
          delete result.merge.branchAhead
          setMerge({ ...result.merge })
          const said = `group ${result.id}'s branch ${branch} has `
          store.update(chain.chainId, (record) => {
            if (typeof record.lastError === 'string' && record.lastError.startsWith(said)) record.lastError = null
          })
        }
        // GitHub #82 C15: with no worktree to merge from, or a chain that no longer merges, reopening would leave the
        // group unmergeable: the commits are said instead, once per count.
        const settledChain = store.readChain(chain.chainId) ?? chain
        if (ahead > 0 && (branchOnly || (settledChain.status !== 'active' && settledChain.status !== 'paused'))) {
          if (ahead !== result.merge.branchAhead) {
            setMerge({ ...result.merge, branchAhead: ahead })
            this.record(store, chain.chainId, { kind: 'cluster.branch-ahead', actor: 'host', detail: { id: result.id, branch, commits: ahead } })
            this.tellBranchAhead(settledChain, store, result.id, branch, ahead)
          }
          continue
        }
        if (branchOnly) continue
        if (ahead > 0) {
          setMerge(undefined)
          this.record(store, chain.chainId, { kind: 'cluster.merge-reopened', actor: 'host', detail: { id: result.id, branch, commits: ahead } })
          continue
        }
        const worker = typeof result.sessionId === 'string' ? this.ctx.get('agents')?.get(result.sessionId) : undefined
        // `hasWork`: the session runs a prompt or has prompts queued (its status can still say idle while one waits for a slot).
        if (worker?.status === 'running' || worker?.hasWork === true) {
          // GitHub #113: on a finished chain nothing comes back for it unless the Host looks again: said once, with why.
          if (settledChain.status === 'done' && result.merge.busyNoted !== true) {
            setMerge({ ...result.merge, busyNoted: true })
            this.record(store, chain.chainId, { kind: 'cluster.cleanup-skipped', actor: 'host', detail: { id: result.id, branch, path, reason: `its worker ${result.sessionId} is still running; tried again when the Host next looks after finished chains` } })
          }
          continue
        }
        // GitHub #124 2.5: the check after the merge reopened a feature its worker still owns: it goes on in this worktree.
        const own = settledChain.sessions.find(session => session.sessionId === result.sessionId)
        const left = own === undefined || own.retiredAt != null || settledChain.status === 'done' ? []
          : (store.readFeatures(chain.chainId)?.features ?? []).filter(feature => feature.passes !== true && feature.assignedSessionId === result.sessionId).map(feature => feature.id)
        if (left.length > 0) {
          if (result.merge.ownerNoted !== true) {
            setMerge({ ...result.merge, ownerNoted: true })
            this.record(store, chain.chainId, { kind: 'cluster.cleanup-skipped', actor: 'host', detail: { id: result.id, branch, path, reason: `its worker ${result.sessionId} still has ${left.join(', ')} to pass` } })
          }
          continue
        }
        // K23: a folder without `.git` is no worktree any more (removed by hand, or half-deleted by a remove that
        // failed): nothing to check for uncommitted work, and `cleanupGroupWorktree` clears what is left and the branch.
        if (existsSync(join(path, '.git')) && await worktreeIsDirty(path)) {
          // K12: kept for its uncommitted changes; said once, so the person knows why it stays.
          if (result.merge.dirtyNoted !== true) {
            setMerge({ ...result.merge, dirtyNoted: true })
            this.record(store, chain.chainId, { kind: 'cluster.cleanup-skipped', actor: 'host', detail: { id: result.id, branch, path, reason: 'uncommitted changes in the worktree' } })
          }
          continue
        }
        // #116 9.1 (GitHub #117): a session still at work in the worktree (a feature review reading it) holds its files
        // open, the move aside fails and git takes over: the cleanup waits for it; its idle evaluation looks again.
        const inUse = this.sessionsIn(settledChain, path)
        if (inUse.length > 0) {
          if (result.merge.inUseNoted !== true) {
            setMerge({ ...result.merge, inUseNoted: true })
            this.record(store, chain.chainId, { kind: 'cluster.cleanup-skipped', actor: 'host', detail: { id: result.id, branch, path, reason: `${inUse.join(', ')} still at work in it; cleaned up once that is done` } })
          }
          continue
        }
        this.assertChainWritable(chain.chainId)
        const { leftover, unlinked, submodules } = await cleanupGroupWorktree({ cwd: chain.cwd, path, branch })
        setMerge({ ...result.merge, cleaned: true, ...(leftover === null ? {} : { leftover }) })
        this.record(store, chain.chainId, { kind: 'cluster.worktree-removed', actor: 'host', detail: { id: result.id, branch, path, ...(unlinked.length === 0 ? {} : { unlinked: unlinked.slice(0, 20) }), ...(submodules.length === 0 ? {} : { submodules }) } })
        if (submodules.length > 0) store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] group ${result.id} committed in the submodule(s) ${submodules.join(', ')}; the commits are in the workspace's copy now (refs/relay/): git submodule update there checks out what the merge recorded, and they still have to be pushed\n`)
        if (leftover !== null) this.dropLeftover(chain.chainId, store, result.id, leftover)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`could not settle the merged group ${result.id} of ${chain.chainId}: ${message}`)
        // #116 9.1 (GitHub #117): a worktree still there after a failed cleanup is said once per reason, on the audit and to the head.
        if (existsSync(path) && result.merge.failNoted !== message.slice(0, 300)) {
          try {
            setMerge({ ...result.merge, failNoted: message.slice(0, 300) })
            this.record(store, chain.chainId, { kind: 'cluster.cleanup-failed', actor: 'host', detail: { id: result.id, branch, path, reason: message.slice(0, 300), partial: !existsSync(join(path, '.git')) } })
            this.tellCleanupFailed(store.readChain(chain.chainId) ?? chain, result.id, path, message)
          } catch { /* said on the next pass */ }
        }
        // `git worktree remove` went through and `git branch -d` refused: the worktree is gone for good, only the branch is left.
        if (!existsSync(path)) {
          try {
            const leftover = typeof error?.leftover === 'string' ? error.leftover : null
            setMerge({ ...result.merge, cleaned: true, branchKept: true, ...(leftover === null ? {} : { leftover }) })
            this.record(store, chain.chainId, { kind: 'cluster.worktree-removed', actor: 'host', detail: { id: result.id, branch, path, branchKept: true, reason: message } })
            if (leftover !== null) this.dropLeftover(chain.chainId, store, result.id, leftover)
          } catch { /* the next pass settles it through the branch above */ }
        }
      }
    }
  },

  /**
   * GitHub #82 C15: a merged group's branch got commits the workspace does not have, and the group cannot be merged again
   * (its worktree is gone, or the chain is over): the head is told while the chain runs; a finished chain shows it to the
   * human as its error.
   */
  /**
   * #116 9.1 (GitHub #117): the sessions of a chain still at work in a folder (a feature review reading a group's
   * worktree), but for the group's own worker, which its caller looks at.
   * @param {object} chain - chain record.
   * @param {string} path - the folder.
   * @returns {string[]} their ids.
   */
  sessionsIn(chain, path) {
    const root = resolve(path)
    const within = folder => typeof folder === 'string' && (resolve(folder) === root || resolve(folder).startsWith(root + sep))
    return (chain.sessions ?? []).filter((session) => {
      if (!within(session.reviewCwd)) return false
      const live = this.ctx.get('agents')?.get(session.sessionId)
      return session.retiredAt == null || live?.status === 'running' || live?.hasWork === true
    }).map(session => session.sessionId)
  },

  /** #116 9.1: tell a running chain's head that a merged group's worktree could not be cleaned up, and why. */
  tellCleanupFailed(chain, groupId, path, message) {
    if (chain.status !== 'active' && chain.status !== 'paused') return
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    try {
      // P22: through the M19 guard, so a head a person stopped is not woken by it.
      this.notifyAgent(head, `<relay_cleanup_failed>\nThe merged group ${groupId}'s worktree ${path} could not be cleaned up: ${message.slice(0, 300)}\nIt is kept and tried again later; nothing in it was merged away. Tell the human if it needs their hand.\n</relay_cleanup_failed>`)
    } catch (error) {
      this.warn(`could not tell the head of ${chain.chainId} about ${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  tellBranchAhead(chain, store, groupId, branch, ahead) {
    const text = `group ${groupId}'s branch ${branch} has ${ahead} commit(s) made after it was merged; they are not in the workspace (merge ${branch} there by hand if they belong)`
    if (chain.status === 'active' || chain.status === 'paused') {
      const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
      if (head !== undefined) {
        try {
          this.notifyAgent(head, `<relay_branch_ahead>\n${text}\n</relay_branch_ahead>`)
          return
        } catch (error) {
          this.warn(`could not tell the head of ${chain.chainId} about ${branch}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    store.update(chain.chainId, (record) => { record.lastError = text })
    this.notice(chain.chainId, 'branch-ahead', { groupId, branch, ahead })
  },

  /**
   * K37 / K39: delete the folder a group's cleanup left, off the chain's lock. Gone, the record forgets it; still
   * there after the retries, it is said once on the record (the panel shows it) and tried again on the next pass.
   * @param {string} chainId - chain.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} groupId - the group.
   * @param {string} folder - the folder to delete.
   * @returns {Promise<boolean>} whether it is gone (resolves once per call; a call while one runs shares it).
   */
  dropLeftover(chainId, store, groupId, folder) {
    const running = this.droppingFolders.get(folder)
    if (running !== undefined) return running
    const work = (async () => {
      this.assertChainWritable(chainId)
      // #116 6.3: what the deletion gave back, from the free space of the volume before and after (other writes
      // meanwhile make it approximate; never below zero).
      const before = freeBytes(dirname(folder))
      const gone = await this.removeFolder(folder)
      const freeAfter = gone && before !== null ? freeBytes(dirname(folder)) : null
      if (freeAfter !== null) this.record(store, chainId, { kind: 'cluster.cleanup-reclaimed', actor: 'host', detail: { id: groupId, path: folder, freedMiB: Math.max(0, Math.round((freeAfter - before) / 1024 ** 2)) } })
      store.update(chainId, (record) => {
        record.launchPlan = { ...record.launchPlan, results: (record.launchPlan?.results ?? []).map((item) => {
          if (item.id !== groupId || item.merge?.leftover !== folder) return item
          if (gone) {
            const { leftover: _gone, leftoverNoted: _noted, ...merge } = item.merge
            return { ...item, merge }
          }
          return { ...item, merge: { ...item.merge, leftoverNoted: true } }
        }) }
      })
      const after = store.readChain(chainId)?.launchPlan?.results?.find(item => item.id === groupId)?.merge
      if (!gone && after?.leftoverNoted === true && this.leftoverNoted.has(folder) === false) {
        this.leftoverNoted.add(folder)
        this.record(store, chainId, { kind: 'cluster.cleanup-incomplete', actor: 'host', detail: { id: groupId, path: folder } })
      }
      return gone
    })().catch((error) => {
      this.warn(`could not delete ${folder}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }).finally(() => this.droppingFolders.delete(folder))
    this.droppingFolders.set(folder, work)
    return work
  },

  /**
   * codex-relay #8: the passing features whose pass says nothing of the workspace's current commit: their own files (any
   * code, for a feature that names none) differ between the commit their verify ran on and HEAD, or their worktree group is
   * not merged. 26/26 once stood for 2 features checked on the merged code and 24 on older commits.
   * @param {object} chain - chain record.
   * @param {object|undefined} document - normalized features.
   * @returns {Promise<Array<{ id: string, why: 'changed'|'unmerged' }>|null>} null when git cannot tell the commit.
   */
  async staleFeatures(chain, document) {
    let head
    try { head = await headCommit(chain.cwd) } catch { return null }
    const plan = chain.launchPlan
    const unmerged = new Set((plan?.results ?? []).filter(result => result.launched === true && result.worktree !== undefined && result.merge?.status !== 'merged')
      .flatMap(result => plan.groups?.find(group => group.id === result.id)?.features ?? []))
    const diffs = new Map()
    const stale = []
    for (const feature of document?.features ?? []) {
      if (feature.passes !== true) continue
      if (unmerged.has(feature.id)) {
        stale.push({ id: feature.id, why: 'unmerged' })
        continue
      }
      const at = feature.verification?.head
      if (at === head) continue
      if (typeof at === 'string' && !diffs.has(at)) diffs.set(at, await differsBetween({ cwd: chain.cwd, from: at, to: head, exclude: this.findChain(chain.chainId).store.truthDir }).catch(() => null))
      const changed = typeof at === 'string' ? diffs.get(at) : null
      const own = Array.isArray(feature.files) && feature.files.length > 0 ? feature.files : null
      if (changed === null || changed.some(file => isDeliveredCode(file) && (own === null || touchesPrefixes(file, own)))) stale.push({ id: feature.id, why: 'changed' })
    }
    return stale
  },

  /**
   * codex-relay #8: staleFeatures for the status, which must not wait for git: the last answer, asked again in the
   * background at most every 20 seconds.
   * @returns {Array<{ id: string, why: string }>|null} null until it is known.
   */
  staleView(chain, document) {
    if (!this.config.pluginVerify || !['active', 'paused'].includes(chain.status) || !(document?.features ?? []).some(feature => feature.passes === true)) return null
    const known = (this.staleKnown ??= new Map()).get(chain.chainId)
    if (known?.running !== true && Date.now() - (known?.at ?? 0) > 20_000) {
      this.staleKnown.set(chain.chainId, { ...known, running: true })
      void this.staleFeatures(chain, document).catch(() => null).then((stale) => {
        this.staleKnown.set(chain.chainId, { at: Date.now(), stale })
        if (JSON.stringify(stale) !== JSON.stringify(known?.stale ?? null)) this.statusCache = null
      })
    }
    const passing = new Set(document.features.filter(feature => feature.passes === true).map(feature => feature.id))
    return known?.stale?.filter(item => passing.has(item.id)) ?? null
  },

  /**
   * P35: note on a merged group that its check after the merge runs (`{ others }`), or clear the note (null).
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} groupId - the group.
   * @param {{ others: boolean }|null} pending - what the check covers, or null once it judged.
   * @returns {boolean} whether the group's merge record holds the change.
   */
  noteReverifyPending(chain, store, groupId, pending) {
    let found = false
    try {
      store.update(chain.chainId, (record) => {
        if (!Array.isArray(record.launchPlan?.results)) return
        record.launchPlan = {
          ...record.launchPlan,
          results: record.launchPlan.results.map((item) => {
            if (item.id !== groupId || item.merge == null) return item
            found = true
            const { reverifyPending: _, ...merge } = item.merge
            return { ...item, merge: pending === null ? merge : { ...merge, reverifyPending: { ...pending, at: new Date().toISOString() } } }
          }),
        }
      })
    } catch (error) {
      this.warn(`could not note the check after merging ${groupId} of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    return found
  },

  /**
   * P35: a check after a merge that a stopping Host or a reloading plugin cut off runs again, once nothing else holds
   * the chain. Not for a finished chain, whose final run judged everything.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {Promise<void>}
   */
  async resumeReverify(chain, store) {
    for (const result of chain.launchPlan?.results ?? []) {
      const current = store.readChain(chain.chainId) ?? chain
      const merge = current.launchPlan?.results?.find(item => item.id === result.id)?.merge
      if (this.unloaded || current.status === 'done' || merge?.status !== 'merged' || merge.reverifyPending == null || this.busyChains.has(chain.chainId)) continue
      if (this.reverifyRuns?.has(`${chain.chainId}\n${result.id}`)) continue
      const group = current.launchPlan?.groups?.find(candidate => candidate.id === result.id)
      if (group === undefined) continue
      this.busyChains.add(chain.chainId, `checking group ${group.id} again after its merge`)
      try {
        this.record(store, chain.chainId, { kind: 'cluster.reverify-resumed', actor: 'host', detail: { id: group.id, since: merge.reverifyPending.at ?? null } })
        await this.reverifyGroup(current, store, group, { others: merge.reverifyPending.others === true })
      } catch (error) {
        this.warn(`could not check group ${group.id} of ${chain.chainId} again after its merge: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        this.busyChains.delete(chain.chainId)
      }
    }
  },

  /**
   * Run a merged group's verify commands again, in the workspace.
   * Only approved commands run (the same rule `verifyFeatures` applies); a failing one reopens its feature
   * and records a `code` blocker for the planning session, as the final run does for a regression.
   * @param {object} chain - chain record (after the merge).
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {{ id: string, features: Array<string> }} group - the merged group.
   * @param {{ others?: boolean }} [options] - others: also the passing features outside the group whose files changed
   *   since their verify ran (codex-relay #8: what a merge broke elsewhere showed only at the final run, all at once).
   * @returns {Promise<{ ok: boolean, failed: Array<object>, skipped: Array<string>, unjudged: Array<string> }>} outcome.
   */
  async reverifyGroup(chain, store, group, { others = false } = {}) {
    const document = store.readFeatures(chain.chainId)
    const also = others ? ((await this.staleFeatures(chain, document)) ?? []).filter(item => item.why === 'changed' && !group.features.includes(item.id)).map(item => item.id) : []
    const approval = new Map(this.commandsOf(chain.chainId, document, undefined).commands.map(entry => [entry.command, entry.approved]))
    const byCommand = new Map()
    const skipped = []
    const awaitingApproval = []
    for (const id of [...group.features, ...also]) {
      const feature = document.features.find(entry => entry.id === id)
      const command = feature === undefined ? '' : resolveVerify(feature, document)
      if (command.length > 0 && approval.get(command) !== true && !also.includes(id)) this.askScriptApproval(chain.chainId, this.commandsOf(chain.chainId, document, undefined).commands.filter(entry => entry.command === command))
      if (command.length === 0 || approval.get(command) !== true) {
        skipped.push(id)
        if (command.length > 0) awaitingApproval.push(id)
        continue
      }
      byCommand.set(command, [...(byCommand.get(command) ?? []), id])
    }
    // Review of #99: one command per turn of the verify queue, so the workers' own checks are not held for the whole
    // group; a part shared by its commands runs once while the code stays; what passed is left for the final run.
    // Review of 1.15.0 (P19, H16): hashed without synchronous git, as runCommands hashes.
    const contentNow = async () => fingerprintOf(await contentMapAsync(chain.cwd, store.truthDir))
    const fingerprint = await contentNow()
    const reuse = { fingerprint: contentNow, at: fingerprint }
    // P35 (GitHub #124 3.5): noted before the commands run, cleared once they judged: a Host that stops or a plugin that
    // reloads meanwhile kills them, and the next plugin runs the check again (lookAfterGroups).
    const pending = byCommand.size > 0 && this.noteReverifyPending(chain, store, group.id, { others })
    const runs = new Map()
    // The note of a check this plugin runs now is not taken for one cut off (resumeReverify).
    const running = `${chain.chainId}\n${group.id}`
    this.reverifyRuns ??= new Set()
    this.reverifyRuns.add(running)
    try {
      for (const command of byCommand.keys()) {
        if (this.unloaded) break
        const one = await this.runSerialized(chain.chainId, () => this.runCommands(chain, [command], chain.cwd, undefined, reuse, { fresh: true }))
        runs.set(command, one.get(command))
      }
    } finally {
      this.reverifyRuns.delete(running)
    }
    // What a stopping plugin killed is no verdict on the merge: nothing is written, the note stays for the next plugin.
    if (this.unloaded) return { ok: false, stopped: true, failed: [], skipped, unjudged: [] }
    if (fingerprint !== null && await contentNow() === fingerprint) {
      const passedRuns = new Map([...runs].filter(([, run]) => run.exitCode === 0 && run.timedOut !== true))
      const earlier = this.finalPassesOf(chain.chainId, store)
      if (earlier?.fingerprint === fingerprint) for (const [command, run] of earlier.runs) if (!passedRuns.has(command)) passedRuns.set(command, run)
      // Review of 1.15.0 (H04): with no command approved nothing ran, and reuse.passed was never made.
      this.keepFinalPasses(chain.chainId, store, { fingerprint, runs: passedRuns, parts: [...new Set([...(earlier?.fingerprint === fingerprint ? earlier.parts : []), ...(reuse.passed ?? [])])] })
    }
    const failed = []
    const unjudged = []
    const patches = []
    for (const [command, run] of runs) {
      for (const id of byCommand.get(command)) {
        if (run.exitCode === 0) {
          patches.push({ id, verification: run })
        } else if (preconditionFailed(run)) {
          // codex-relay #8: the command did not judge the feature: it is no regression, and the finish still needs it.
          unjudged.push({ id, command, exitCode: run.exitCode, outputTail: clipTail(run.outputTail) })
        } else {
          failed.push({ id, command, exitCode: run.exitCode, timedOut: run.timedOut, outputTail: clipTail(run.outputTail) })
          patches.push({ id, passes: false, verification: run, ...releaseIfOwnerGone(store.readChain(chain.chainId) ?? chain, document.features.find(entry => entry.id === id)) })
        }
      }
    }
    if (patches.length > 0) store.patchFeatures(chain.chainId, patches)
    this.record(store, chain.chainId, {
      kind: 'verify.ran',
      actor: 'host',
      detail: { features: [...group.features, ...also], after: 'merge', group: group.id, runs: [...runs.values()].map(runSummary) },
    })
    if (pending) this.noteReverifyPending(chain, store, group.id, null)
    for (const item of failed) {
      this.record(store, chain.chainId, { kind: 'feature.regressed', actor: 'system', detail: { id: item.id, command: item.command, exitCode: item.exitCode } })
    }
    if (failed.length > 0) {
      const action = `after merging group ${group.id}, ${failed.map(item => item.id).join(', ')} no longer pass their verify command in the workspace and were reopened; fix the merged result.`
      this.recordBlocker(store, chain.chainId, { kind: 'code', who: 'model', action })
      this.record(store, chain.chainId, { kind: 'blocker.set', actor: 'host', detail: { kind: 'code', action } })
      // GitHub #82 C1: the head is told; the blocker stops it being prompted to go on.
      const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
      try {
        this.notifyAgent(head, [
          '<relay_merge_regressed>',
          `Chain ${chain.chainId}: ${action}`,
          ...failed.map(item => `- ${item.id}: ${item.command} ${item.timedOut ? 'timed out' : `exited ${item.exitCode ?? 'none'}`}${item.outputTail ? `\n${item.outputTail}` : ''}`),
          'They are yours now unless their worker is still at work. Fix them in the workspace, pass them with relay_checkpoint, then clear the blocker (blocker: null).',
          '</relay_merge_regressed>',
        ].join('\n'))
      } catch (error) {
        this.warn(`could not tell ${chain.currentSessionId} about the regression after merging ${group.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    // GitHub #124 2.5: and the worker that still owns one: it goes on in its worktree, which lacks what the merge met.
    const now = store.readChain(chain.chainId) ?? chain
    const worker = now.launchPlan?.results?.find(item => item.id === group.id)?.sessionId
    const its = failed.filter(item => store.readFeatures(chain.chainId)?.features.find(feature => feature.id === item.id)?.assignedSessionId === worker)
    if (typeof worker === 'string' && its.length > 0 && now.sessions.find(session => session.sessionId === worker)?.retiredAt == null) {
      try {
        const head = await headCommit(chain.cwd)
        // Review of 1.15.0 (H04): the sandbox keeps the worker from git merge; the host brings its branch up to the
        // merged workspace (a fast-forward: the workspace holds the branch since this merge).
        const tree = now.launchPlan?.results?.find(item => item.id === group.id)?.worktree
        const forwarded = typeof tree?.path === 'string' && await fastForwardGroup({ tree, commit: head }).then(() => true, (error) => {
          this.warn(`could not bring group ${group.id}'s branch up to ${head}: ${error instanceof Error ? error.message : String(error)}`)
          return false
        })
        // E04d (P26): through the M19 guard, so a worker a person stopped is not woken by it.
        this.notifySession(worker, [
          '<relay_merge_regressed>',
          `Chain ${chain.chainId}: your group ${group.id} was merged, and in the merged workspace ${its.map(item => item.id).join(', ')} no longer pass their verify command:`,
          ...its.map(item => `- ${item.id}: ${item.command} ${item.timedOut ? 'timed out' : `exited ${item.exitCode ?? 'none'}`}${item.outputTail ? `\n${item.outputTail}` : ''}`),
          forwarded
            ? `They are still yours, and your worktree stays. The host brought your branch up to the merged workspace (${head}). Fix them there and pass them again with relay_checkpoint: the host commits your changes to the branch, and they are merged after that.`
            : `They are still yours, and your worktree stays. Take the workspace's state into your branch there (git merge ${head}), fix them, commit, and pass them again with relay_checkpoint; the new commits are merged after that.`,
          '</relay_merge_regressed>',
        ].join('\n'))
      } catch (error) {
        this.warn(`could not tell ${worker} about the regression after merging ${group.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (unjudged.length > 0) {
      for (const item of unjudged) this.record(store, chain.chainId, { kind: 'feature.precondition', actor: 'system', detail: { id: item.id, command: item.command, after: 'merge' } })
      try {
        const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
        this.notifyAgent(head, [
          '<relay_merge_unjudged>',
          `Chain ${chain.chainId}: after merging group ${group.id}, these verify commands stopped at a precondition (exit 75) and judged nothing; the features stay passed:`,
          ...preconditionReasons(unjudged).map(line => `- ${line}`),
          'Restore each condition once (rebuild, install, check the file out again); do not rework the features for it. The finish runs the commands again.',
          '</relay_merge_unjudged>',
        ].join('\n'))
      } catch (error) {
        this.warn(`could not tell ${chain.currentSessionId} what the check after merging ${group.id} could not judge: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.statusCache = null
    // Review of 1.15.0 (H04): what was not checked because its command waits for a human's approval is said so.
    const message = awaitingApproval.length > 0 ? `not checked after the merge: the verify commands of ${awaitingApproval.join(', ')} wait for a human's approval in the relay panel; the merge itself went through, and the finish runs them once approved` : undefined
    return { ok: failed.length === 0, failed, skipped, unjudged: unjudged.map(item => item.id), ...(message === undefined ? {} : { awaitingApproval, message }) }
  },

  /**
   * Open the launch groups that were waiting for features to pass, once those pass.
   * Called after checkpoints and evaluations; it never throws for a chain that has nothing to do.
   * A group that fails to open becomes a plain failure, so it is not retried forever; one that found every session
   * place taken keeps waiting and is tried again each slotRetryMs (GitHub #85).
   * @param {string} chainId - chain identity.
   * @returns {Promise<void>} settles when every releasable group was handled.
   */
  async launchWaitingGroups(chainId) {
    let found
    try {
      found = this.findChain(chainId)
    } catch {
      return
    }
    const { chain, store } = found
    const stored = chain.launchPlan?.results
    if (chain.mode !== 'cluster' || chain.status !== 'active' || !Array.isArray(stored) || !stored.some(result => result.waiting === true)) return
    if (this.busyChains.has(chain.chainId)) return
    const head = this.ctx.get('agents')?.get(chain.currentSessionId)
    if (head === undefined) return
    this.busyChains.add(chain.chainId)
    try {
      const document = store.readFeatures(chain.chainId)
      const results = stored.slice()
      const opened = []
      const failed = []
      let waiting = false
      // GitHub #124 2.2: each result is written as it comes, as at the launch: relayd stopped while the next group opened,
      // and the one just opened was taken for waiting: its worktree and its worker were nobody's.
      // One that cannot be written then (relay.json held for a moment) is written with the next, or once the round is over.
      const unsaved = new Map()
      const save = () => {
        store.update(chain.chainId, (record) => { record.launchPlan = { ...record.launchPlan, results: record.launchPlan.results.map(item => unsaved.get(item.id) ?? item) } })
        unsaved.clear()
      }
      const keep = (index, result) => {
        results[index] = result
        unsaved.set(result.id, result)
        try { save() } catch (error) { this.warn(`could not record group ${result.id} of ${chain.chainId} yet: ${error instanceof Error ? error.message : String(error)}`) }
      }
      for (let index = 0; index < results.length; index += 1) {
        if (results[index].waiting !== true) continue
        const group = chain.launchPlan.groups?.find(candidate => candidate.id === results[index].id)
        if (group === undefined || this.unmetDependencies(document, group).length > 0) continue
        try {
          // Review of 1.15.0 (M23): the opening is written into the waiting result before git makes the worktree.
          const mark = (opening) => {
            const { opening: _old, ...rest } = results[index]
            results[index] = opening === null ? rest : { ...rest, opening }
            unsaved.set(rest.id, results[index])
            save()
          }
          keep(index, await this.openClusterGroup(chain, store, head, group, results, { prior: results[index].opening, mark }))
          opened.push({ ...group, sessionId: results[index].sessionId })
          this.record(store, chain.chainId, { kind: 'cluster.group-launched', actor: 'host', detail: { id: group.id, sessionId: results[index].sessionId } })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (error?.code === 'space_wait') {
            if (!results[index].waitsForSpace || results[index].reason!==message) {
              // Review of 1.15.0 (M24): written like the other waits; the retry timer reads the stored result.
              keep(index, this.spaceWaitingGroup(chain,store,group,message))
              waiting = true
            }
            continue
          }
          if (isSlotRefusal(error)) {
            // GitHub #85: still no place; it keeps waiting (the result is rewritten only when it starts to wait).
            if (results[index].waitsForSlot !== true) {
              keep(index, this.slotWaitingGroup(chain, store, group, message))
              waiting = true
            } else {
              this.noteSlotWait(`${chain.chainId}\ngroup\n${group.id}`)
            }
            continue
          }
          this.endSlotWait(`${chain.chainId}\ngroup\n${group.id}`)
          if (error?.code === 'workspace_dirty') {
            // GitHub #86: released mid-work, the shared workspace is rarely clean: the group waits for a commit
            // instead of failing; the head is told once which files stand in its way.
            // GitHub #88: not while a verify run of the plugin holds the change; told once it does not.
            if (results[index].waitsForClean !== true || (results[index].duringVerify === true && error.duringVerify !== true)) {
              keep(index, this.cleanWaitingGroup(chain, store, head, group, error))
              waiting = true
            }
            continue
          }
          keep(index, { id: group.id, launched: false, reason: message })
          failed.push({ id: group.id, features: group.features, reason: message })
          this.record(store, chain.chainId, { kind: 'cluster.group-failed', actor: 'host', detail: { id: group.id, error: message } })
        }
      }
      if (unsaved.size > 0) save()
      if (results.some(retriesByItself)) this.scheduleGroupSlotRetry(chain.chainId)
      if (opened.length === 0 && failed.length === 0 && !waiting) return
      if (failed.length > 0) store.update(chain.chainId, (record) => { record.lastError = `cluster groups not launched: ${failed.map(item => item.id).join(', ')}` })
      const settled = store.readChain(chain.chainId)
      if (settled !== undefined) this.remember(settled, store)
      if (opened.length > 0) {
        try {
          this.notifyAgent(head, renderClusterGroupOpenedNotice({ chainId: chain.chainId, groups: opened }))
        } catch (error) {
          this.warn(`could not queue the group-opened notice: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // GitHub #86: a group that will not open leaves its features with nobody; the head is told they are its now.
      if (failed.length > 0) {
        try {
          this.notifyAgent(head, renderClusterGroupFailedNotice({ chainId: chain.chainId, groups: failed }))
        } catch (error) {
          this.warn(`could not queue the group-failed notice: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      this.busyChains.delete(chain.chainId)
    }
  },

  holdWorkerFault(sessionId,code,action,chainId){
    // H05: a worker the Host could not load has no session to locate it by; its chain is named instead.
    const member=chainId===undefined ? this.locate(this.ctx.get('agents')?.get(sessionId)?.session??{id:sessionId}) : this.findChain(chainId)
    if(!member)return
    const {chain,store}=member
    const worker=chain.sessions.find(s=>s.sessionId===sessionId)
    if(!worker || !this.isWorker(worker) || worker.retiredAt || worker.blocker || this.guard.tamperOf(chain.chainId))return
    if(!['active','paused'].includes(chain.status) || !store.readFeatures(chain.chainId)?.features.some(f=>!f.passes&&f.assignedSessionId===sessionId))return
    const blocker={kind:'external',who:'human',action,since:new Date().toISOString()}
    store.update(chain.chainId,r=>{r.sessions.find(s=>s.sessionId===sessionId).blocker=blocker})
    this.record(store,chain.chainId,{kind:'blocker.set',actor:'host',detail:{sessionId,code,...blocker}})
    this.statusCache=null
  },

  async groupCandidate(chainId,groupId,expected) {
    // H15 / P36: the delivery of a chain another DSH holds is that DSH's; checkIdle checks again between the steps.
    this.assertChainWritable(chainId)
    const {chain,store}=this.findChain(chainId)
    const entry=chain.launchPlan?.results?.find(g=>g.id===groupId)
    const group=chain.launchPlan?.groups?.find(g=>g.id===groupId)
    if(!entry?.worktree || !group || this.busyChains.has(chainId))throw Error('工作组不可用或任务忙碌')
    const checkIdle=()=>{
      this.assertChainWritable(chainId)
      const current=store.readChain(chainId)
      const result=current.launchPlan?.results?.find(g=>g.id===groupId)
      const worker=current.sessions.find(s=>s.sessionId===entry.sessionId)
      const agent=this.ctx.get('agents')?.get(entry.sessionId)
      if(this.guard.tamperOf(chainId) || result?.sessionId!==entry.sessionId || result.merge?.status==='merged' ||
        JSON.stringify(entry.worktree)!==JSON.stringify(result.worktree) || current.status!=='paused' ||
        !worker || worker.retiredAt || agent?.hasWork || agent?.status!=='idle')throw Error('请先暂停任务，等待工作线程停止并核对工作树')
    }
    this.busyChains.add(chainId,'review candidate '+groupId)
    try{
      const document=store.readFeatures(chainId)
      const scopes=group.features.map(id=>document?.features.find(f=>f.id===id)?.files)
      if(scopes.some(paths=>!paths?.length))throw Error('需要先声明组文件范围')
      const approved=new Set(this.commandsOf(chainId,document).commands.filter(e=>e.approved && !e.remote).map(e=>e.command))
      const commands=this.config.pluginVerify ? [...new Set(document.features.filter(f=>group.features.includes(f.id))
        .map(f=>resolveVerify(f,document)).filter(cmd=>cmd && approved.has(cmd)))] : []
      // Preserve the fork point for merge and cleanup. Only a previous
      // host-approved commit can advance the next preview's baseline.
      const tree={...entry.worktree,base:entry.candidateHead ?? entry.worktree.base}
      if(expected && entry.candidateReceipt?.digest===expected){
        return await replayCandidate({chainId,groupId,cwd:chain.cwd,tree,receipt:entry.candidateReceipt,checkIdle})
      }
      const manifest=await deliverCandidate({chainId,groupId,cwd:chain.cwd,tree,files:scopes.flat(),expected,checkIdle,commands})
      if(manifest.commit){
        checkIdle()
        store.update(chainId,current=>{
          const result=current.launchPlan.results.find(g=>g.id===groupId)
          result.candidateHead=manifest.commit
          result.candidateReceipt={...manifest,verification:'复验未完成，请手动核对'}
        })
        this.record(store,chainId,{kind:'cluster.candidate-committed',actor:'human',detail:manifest})
        this.statusCache=null
        try{
          const runs=commands.length ? await this.runSerialized(chainId,()=>{
            checkIdle()
            return this.runCommands(chain,commands,entry.worktree.sessionCwd||entry.worktree.path)
          }) : new Map()
          manifest.verification=!runs.size?'未执行，请核对命令审批':Array.from(runs.values()).every(r=>r.exitCode===0&&!r.timedOut)?'已批准的命令通过':'有命令未通过，请检查'
        }catch{manifest.verification='复验未完成，请手动核对'}
        store.update(chainId,current=>{
          const receipt=current.launchPlan.results.find(g=>g.id===groupId)?.candidateReceipt
          if(receipt?.commit===manifest.commit)receipt.verification=manifest.verification
        })
        this.statusCache=null
        this.record(store,chainId,{kind:'cluster.candidate-checked',actor:'host',detail:{groupId,commit:manifest.commit,verification:manifest.verification}})
      }
      return manifest
    }finally{this.busyChains.delete(chainId)}
  },

  /**
   * Review of 1.15.0 (H04): a worker in a worktree group cannot commit under the host's default sandbox, so once a
   * checkpoint asks to pass features of an unmerged worktree group (one merged before and reopened for rework counts),
   * the host commits the worktree's changes to the group branch (commitGroupWork): the merge and the finish find them
   * there. Called after their verify ran and before the passes are recorded. A group whose worktree is clean (its worker
   * could commit) gets no commit. Never throws: a commit that failed is logged and returned, and the merge still says
   * the worktree has uncommitted changes.
   * @param {object} agent - the session that checkpointed.
   * @param {string} [chainId] - chain identity.
   * @param {Array<string>} ids - features the checkpoint marks passing.
   * @returns {Promise<Array<{ group: string, commit?: string, files?: Array<string>, left?: Array<string>, error?: string }>>} one entry per group committed or failed.
   */
  async commitGroupPasses(agent, chainId, ids) {
    const out = []
    let chain, store
    try {
      ({ chain, store } = this.resolveChain(agent, chainId))
    } catch {
      return out
    }
    for (const result of chain.launchPlan?.results ?? []) {
      const group = chain.launchPlan.groups?.find(candidate => candidate.id === result.id)
      if (group?.isolation !== 'worktree' || result.launched !== true || typeof result.worktree?.path !== 'string' || result.merge?.status === 'merged') continue
      const passed = group.features.filter(id => ids.includes(id))
      if (passed.length === 0 || !existsSync(join(result.worktree.path, '.git'))) continue
      try {
        this.assertChainWritable(chain.chainId)
        const outcome = await this.runSerialized(chain.chainId, () => commitGroupWork({ cwd: chain.cwd, tree: result.worktree, message: `relay ${group.id}: ${passed.join(', ')} passed (committed by the host for the group's session)` }))
        if (!outcome.committed) continue
        this.record(store, chain.chainId, { kind: 'cluster.work-committed', actor: 'host', detail: { id: group.id, features: passed, commit: outcome.commit, files: outcome.files.slice(0, 50), ...(outcome.left.length > 0 ? { left: outcome.left.slice(0, 20) } : {}) } })
        out.push({ group: group.id, commit: outcome.commit, files: outcome.files, ...(outcome.left.length > 0 ? { left: outcome.left } : {}) })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.warn(`could not commit group ${group.id}'s work for ${passed.join(', ')} in ${chain.chainId}: ${message}`)
        this.record(store, chain.chainId, { kind: 'cluster.work-commit-failed', actor: 'host', detail: { id: group.id, features: passed, error: message.slice(0, 300) } })
        out.push({ group: group.id, error: message })
      }
    }
    if (out.length > 0) this.statusCache = null
    return out
  },

  spaceWaitingGroup(chain,store,group,reason) {
    this.record(store,chain.chainId,{kind:'cluster.group-waiting',actor:'host',detail:{id:group.id,error:reason}})
    return {id:group.id,launched:false,waiting:true,waitsFor:[],waitsForSpace:true,reason}
  },

  /**
   * GitHub #85: the result of a group that found every session place taken: it waits, like a group waiting for its
   * dependencies, and its features stay out of the head's hands. The wait is recorded once.
   * @returns {object} the waiting result.
   */
  slotWaitingGroup(chain, store, group, reason) {
    if (this.noteSlotWait(`${chain.chainId}\ngroup\n${group.id}`)) {
      this.record(store, chain.chainId, { kind: 'cluster.group-waiting', actor: 'host', detail: { id: group.id, error: reason } })
    }
    return { id: group.id, launched: false, waiting: true, waitsFor: [], waitsForSlot: true, reason: `waits for a background session place: ${reason}` }
  },

  /**
   * GitHub #86: the result of a worktree group released while the workspace has uncommitted changes to tracked files.
   * It waits for them to be committed (or stashed): the worktree starts from HEAD and would miss them. The wait is
   * recorded once, and the head, when given, is told which files and that the group's features are not its own.
   * @returns {object} the waiting result.
   */
  cleanWaitingGroup(chain, store, head, group, error) {
    const files = Array.isArray(error?.files) ? error.files : []
    const message = error instanceof Error ? error.message : String(error)
    // GitHub #88: a verify run of the plugin changing files is not the head's to commit: it is not told, and the
    // group is tried again once the run has restored them.
    const duringVerify = error?.duringVerify === true
    this.record(store, chain.chainId, { kind: 'cluster.group-waiting', actor: 'host', detail: { id: group.id, error: message, files: files.slice(0, 20), ...(duringVerify ? { duringVerify: true } : {}) } })
    if (duringVerify) {
      return { id: group.id, launched: false, waiting: true, waitsFor: [], waitsForClean: true, duringVerify: true, files: files.slice(0, 20), reason: `waits for a verify run of the plugin to finish, which changed ${files.slice(0, 5).join(', ')}` }
    }
    try {
      this.notifyAgent(head, renderGroupWaitsCleanNotice({ chainId: chain.chainId, group, files }))
    } catch (noticeError) {
      this.warn(`could not tell the head that group ${group.id} waits for a commit: ${noticeError instanceof Error ? noticeError.message : String(noticeError)}`)
    }
    // At the launch there is no head yet: the launch notice tells it.
    return { id: group.id, launched: false, waiting: true, waitsFor: [], waitsForClean: true, told: true, files: files.slice(0, 20), reason: `waits for the workspace to be committed: ${message}` }
  },

  /**
   * GitHub #86: a human reopens a group that did not open. It waits again (for its dependencies, a session place or a
   * commit, as the case may be) and is tried at once; refused while any of its features passes or is delegated.
   * @param {{ chainId: string, groupId: string }} input - chain and group id.
   * @returns {Promise<object>} the group's result after the try.
   */
  async relaunchGroup({ chainId, groupId }) {
    const { chain, store } = this.findChain(chainId)
    if (chain.mode !== 'cluster' || (chain.status !== 'active' && chain.status !== 'paused')) {
      throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} is ${chain.status}; a group is reopened while a cluster chain is active or paused`)
    }
    const group = chain.launchPlan?.groups?.find(candidate => candidate.id === groupId)
    const result = (chain.launchPlan?.results ?? []).find(item => item.id === groupId)
    if (group === undefined || result === undefined) throw new RelayError(RELAY_CODES.invalid, `chain ${chain.chainId} has no launch group ${groupId}`)
    if (result.launched !== false || result.waiting === true) throw new RelayError(RELAY_CODES.invalid, `group ${groupId} ${result.waiting === true ? 'is already waiting to open' : 'is open'}`)
    const document = store.readFeatures(chain.chainId)
    const taken = group.features.filter(id => {
      const feature = document?.features.find(entry => entry.id === id)
      return feature === undefined || feature.passes === true || (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0)
    })
    if (taken.length > 0) throw new RelayError(RELAY_CODES.invalid, `group ${groupId} cannot be reopened: ${taken.join(', ')} already pass or are delegated`)
    if (this.busyChains.has(chain.chainId)) throw new RelayError(RELAY_CODES.busy, `chain ${chain.chainId} is busy; retry in a moment${this.busyChains.heldNote(chain.chainId)}`)
    const waitsFor = this.unmetDependencies(document, group)
    store.update(chain.chainId, record => {
      record.launchPlan = { ...record.launchPlan, results: record.launchPlan.results.map(item => item.id === groupId ? { id: groupId, launched: false, waiting: true, reopened: true, waitsFor, reason: waitsFor.length > 0 ? `waits for ${waitsFor.join(', ')} to pass` : 'reopened' } : item) }
      if (typeof record.lastError === 'string' && record.lastError.startsWith('cluster groups not launched')) record.lastError = null
    })
    this.record(store, chain.chainId, { kind: 'cluster.group-reopened', actor: 'human', detail: { id: groupId } })
    const settled = store.readChain(chain.chainId)
    if (settled !== undefined) this.remember(settled, store)
    await this.launchWaitingGroups(chain.chainId)
    // No head loaded or the chain paused: it opens on the next try.
    if (store.readChain(chain.chainId)?.launchPlan?.results?.find(item => item.id === groupId)?.waiting === true) this.scheduleGroupSlotRetry(chain.chainId)
    this.statusCache = null
    return store.readChain(chain.chainId)?.launchPlan?.results?.find(item => item.id === groupId)
  },

  /**
   * GitHub #85/#86: try the chain's groups that wait for a session place or a commit again in slotRetryMs; one timer
   * per chain. It stops once none waits or the chain is over; a chain paused meanwhile keeps its timer.
   * @param {string} chainId - chain identity.
   */
  scheduleGroupSlotRetry(chainId) {
    if (this.groupSlotTimers.has(chainId) || this.unloaded) return
    const handle = setTimeout(() => {
      this.groupSlotTimers.delete(chainId)
      if (this.unloaded) return
      // H15: a chain another DSH on this computer took over is retried there.
      if (!this.claims.claim(chainId)) return
      let chain
      try {
        chain = this.findChain(chainId).chain
      } catch {
        return
      }
      if (!['active', 'paused'].includes(chain.status) || !(chain.launchPlan?.results ?? []).some(retriesByItself)) return
      // Busy, paused, or no head loaded: launchWaitingGroups does nothing now, so the timer is set again.
      void this.launchWaitingGroups(chainId)
        .catch(error => this.warn(`could not retry the groups of ${chainId} waiting for a session place: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => {
          let now
          try {
            now = this.findChain(chainId).chain
          } catch {
            return
          }
          if (['active', 'paused'].includes(now.status) && (now.launchPlan?.results ?? []).some(retriesByItself)) this.scheduleGroupSlotRetry(chainId)
        })
    }, this.slotRetryMs())
    handle.unref?.()
    this.groupSlotTimers.set(chainId, handle)
  },

  /**
   * Give a launched cluster worker a goal for its own features, so it does not stop after one turn.
   * Never throws: a missing goals service or a failed create only costs the worker its goal.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} sessionId - the worker session.
   * @param {{ title: string, features: Array<string> }} group - the group the worker owns.
   * @returns {void}
   */
  seedClusterWorkerGoal(chain, store, sessionId, group) {
    const goals = this.ctx.get('goals')
    const child = this.ctx.get('agents')?.get(sessionId)
    if (goals === undefined || typeof goals.create !== 'function' || typeof goals.get !== 'function' || child === undefined) {
      this.warn(`worker ${sessionId} has no goal: the goals service or the session is unavailable`)
      return
    }
    try {
      // A goal the user already put on this session is theirs: never replace it.
      const existing = this.goalOf(child)
      if (existing !== undefined && existing.phase !== 'complete') return
      const owned = (store.readFeatures(chain.chainId)?.features ?? []).filter(feature => feature.assignedSessionId === sessionId).map(feature => feature.id)
      const view = goals.create(child, {
        objective: `${chain.objective} — ${group === undefined ? 'delegated work' : `cluster group ${group.title}`}: features ${(group?.features ?? owned).join(', ')}. ${GOAL_KEEP_RULE}`,
        maxGoalRounds: this.config.goalRoundsPerHandoff,
      })
      if (typeof view?.id !== 'string') return
      store.update(chain.chainId, record => {
        const entry = record.sessions.find(session => session.sessionId === sessionId)
        if (entry !== undefined) {
          entry.goalId = view.id
          entry.goalSeeded = true
        }
      })
      // The goal was just created armed in this process; a later disarm is somebody's decision (same as a handoff successor).
      this.statsFor(sessionId).rearmChecked = true
    } catch (error) {
      this.warn(`could not create a goal for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /**
   * A worker's plugin-created goal with the live session that has it.
   * Only a goal the plugin recorded on the entry (`goalSeeded`, and the id still matches the live goal)
   * qualifies: a goal the user set on a worker is the user's.
   * @param {object|undefined} entry - the worker's session entry.
   * @returns {{ goals: object, agent: object, view: object }|undefined} undefined when the worker has no such goal or is not loaded.
   */
  workerGoalOf(entry) {
    if (entry?.goalSeeded !== true || typeof entry.goalId !== 'string') return undefined
    const goals = this.ctx.get('goals')
    const agent = this.ctx.get('agents')?.get(entry.sessionId)
    if (goals === undefined || agent === undefined) return undefined
    const view = this.goalOf(agent)
    if (view === undefined || view.id !== entry.goalId) return undefined
    return { goals, agent, view }
  },

  /**
   * Bring a worker's plugin-created goal in line with the chain and with the work the worker owns.
   * The one place that pauses, resumes, re-arms or completes such a goal; callers only say that something
   * changed. It decides from the current state, so running it twice does nothing the second time, and a
   * worker that is not loaded is simply looked at again by its next evaluation. A goal a human paused (no
   * `goalPausedByRelay` on the entry) and a goal the user created are never touched. Never throws.
   * 1. The chain is done or failed: the goal ends.
   * 2. The worker owns no unfinished feature, or the chain is paused: the goal is paused and flagged.
   * 3. The chain is active and the worker owns work: a goal this plugin paused is resumed; a goal left disarmed
   *    by a reload is re-armed, once per session load.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object|undefined} entry - the worker's session entry.
   * @param {{ features: Array<object> }|undefined} [given] - features.json as the caller already read it; read here when absent.
   * @returns {void}
   */
  syncWorkerGoal(chain, store, entry, given) {
    try {
      let currentEntry = entry
      let found = this.workerGoalOf(currentEntry)
      // An older chain's worker (or one whose goal creation failed once) gets
      // its native goal back when it still owns unfinished work.
      if (found === undefined && (currentEntry.retiredAt === null || currentEntry.retiredAt === undefined) && chain.status === 'active' && this.ctx.get('workingDirectory') !== undefined) {
        const goalsForBackfill = this.ctx.get('goals')
        if (typeof goalsForBackfill?.create === 'function' && typeof goalsForBackfill?.get === 'function') {
          this.seedClusterWorkerGoal(chain, store, currentEntry.sessionId, undefined)
          const fresh = store.readChain(chain.chainId)?.sessions.find(session => session.sessionId === currentEntry.sessionId)
          if (fresh !== undefined) currentEntry = fresh
          found = this.workerGoalOf(currentEntry)
        }
      }
      if (found === undefined) return
      const { goals, agent, view } = found
      const ref = { id: view.id, revision: view.revision }
      const detail = { sessionId: agent.id, goalId: view.id }
      const setFlag = value => store.update(chain.chainId, record => {
        const target = record.sessions.find(session => session.sessionId === currentEntry.sessionId)
        if (target === undefined) return
        if (value) target.goalPausedByRelay = true
        else delete target.goalPausedByRelay
      })
      // A goal that is no longer paused was taken over by a human: the flag is spent, and a later pause is theirs.
      let pausedByRelay = currentEntry.goalPausedByRelay === true
      if (pausedByRelay && view.phase !== 'paused') {
        setFlag(false)
        pausedByRelay = false
      }
      if (chain.status === 'done' || chain.status === 'failed') {
        if (['active', 'paused', 'blocked'].includes(view.phase) && typeof goals.complete === 'function') {
          goals.complete(agent, ref)
          this.record(store, chain.chainId, { kind: 'goal.completed', actor: 'system', detail })
        }
        if (pausedByRelay) setFlag(false)
        return
      }
      const document = given ?? store.readFeatures(chain.chainId)
      const owns = (document?.features ?? []).some(feature => feature.assignedSessionId === agent.id && !feature.passes)
      // A worker's own blocker stops its goal as a chain pause does (the chain no longer pauses for it).
      const blocked = currentEntry.blocker !== null && currentEntry.blocker !== undefined
      if (!owns || chain.status === 'paused' || blocked) {
        if (view.phase === 'active' && typeof goals.pause === 'function') {
          this.pauseGoalAsRelay(goals, agent, ref)
          setFlag(true)
          this.record(store, chain.chainId, { kind: 'goal.paused', actor: 'system', detail: { ...detail, why: !owns ? 'no-work' : chain.status === 'paused' ? 'chain-paused' : 'blocked' } })
        }
        return
      }
      if (chain.status !== 'active') return
      // M19: a worker a person stopped goes on only after that person's next word (or a press of 「继续」).
      if (this.isUserInterrupted(chain, agent.id)) return
      // H07: a goal the round driver stopped (a model error, max-tokens, a person who stopped it and spoke again) goes on.
      if (this.resumeStoppedGoal(chain, store, agent, view, { worker: true })) return
      // H07: a goal it marked complete with its features open is rebuilt; one out of rounds gets more, or its features go back.
      const open = (document?.features ?? []).filter(feature => feature.assignedSessionId === agent.id && !feature.passes)
      if (this.rebuildCompletedGoal(chain, store, agent, currentEntry, view, { worker: true, open })) return
      if (view.phase === 'blocked' && view.blockedReason?.code === 'round-limit') {
        this.extendWorkerRounds(chain, store, currentEntry, agent, document)
        return
      }
      const roundsLeft = view.roundsStarted < view.maxGoalRounds
      if (view.phase === 'paused' && pausedByRelay && roundsLeft && typeof goals.resume === 'function') {
        goals.resume(agent, ref)
        setFlag(false)
        this.record(store, chain.chainId, { kind: 'goal.resumed', actor: 'system', detail })
        return
      }
      // The host disarms goals each time a session is loaded: one re-arm attempt per load, like the head's.
      const stats = this.statsFor(agent.id)
      if (!this.config.rearmGoalOnReload || stats.rearmChecked) return
      stats.rearmChecked = true
      if (view.phase === 'active' && view.activation === 'disarmed' && stats.wrapupSentAt === 0 && roundsLeft
        && typeof goals.resume === 'function') {
        goals.resume(agent, ref)
        this.record(store, chain.chainId, { kind: 'goal.rearmed', actor: 'system', detail })
      }
    } catch (error) {
      this.warn(`could not sync the goal of worker ${entry?.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /**
   * H07: a worker's goal used up its rounds with its features open. It gets goalRoundsPerHandoff more, up to
   * WORKER_ROUND_EXTENSIONS times in a row with none of its features passing between; then its features go back to the
   * head, which is told. A worker on its way out (its context wrap-up went) is the wrap-up's.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} entry - the worker's session entry.
   * @param {object} agent - the live worker, idle.
   * @param {{ features: Array<object> }|undefined} document - features.json.
   * @returns {void}
   */
  extendWorkerRounds(chain, store, entry, agent, document) {
    const stats = this.statsFor(agent.id)
    if (agent.status !== 'idle' || stats.wrapupSentAt !== 0) return
    const features = document?.features ?? []
    const passed = features.filter(feature => feature.assignedSessionId === agent.id && feature.passes === true).length
    if (stats.extendMark !== passed) stats.roundExtensions = 0
    stats.extendMark = passed
    if ((stats.roundExtensions ?? 0) < WORKER_ROUND_EXTENSIONS) {
      if (this.reviveWorkerGoal(chain, store, entry, 'round-limit')) stats.roundExtensions = (stats.roundExtensions ?? 0) + 1
      return
    }
    const owned = features.filter(feature => feature.assignedSessionId === agent.id && !feature.passes)
    if (owned.length === 0) return
    const ids = owned.map(feature => feature.id)
    const rounds = this.goalOf(agent)?.maxGoalRounds ?? null
    store.patchFeatures(chain.chainId, owned.map(feature => ({ id: feature.id, assignedSessionId: null })))
    store.appendProgress(chain.chainId, `- [${new Date().toISOString()}] returning ${ids.join(', ')} from worker ${agent.id}: its goal used ${rounds ?? '?'} rounds (${WORKER_ROUND_EXTENSIONS} extensions with none of its features passing)\n`)
    this.record(store, chain.chainId, { kind: 'delegation.returned', actor: 'system', detail: { sessionId: agent.id, features: ids, why: 'rounds', rounds } })
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    try {
      this.notifyAgent(head, [
        '<relay_worker_out_of_rounds>',
        `Worker session ${agent.id} of chain ${chain.chainId} used ${rounds ?? 'all its'} goal rounds (its goal was extended ${WORKER_ROUND_EXTENSIONS} times with none of its features passing) and still has ${ids.join(', ')} not passing.`,
        `They are yours again (unassigned in features.json); the worker is retired. Read what it wrote in ${join(store.truthDir, chain.chainId, 'PROGRESS.md')}, then work them yourself (a worktree group's features in its worktree: relay_status groups), split them, or delegate them again.`,
        '</relay_worker_out_of_rounds>',
      ].join('\n'))
    } catch (error) {
      this.warn(`could not tell the head that worker ${agent.id} ran out of rounds: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (typeof chain.currentSessionId === 'string') this.scheduleEvaluate(chain.currentSessionId, 0)
    this.retireIdleWorker(store.readChain(chain.chainId) ?? chain, store, entry)
  },

  /**
   * H07: put a worker's plugin goal back to work: a completed one is rebuilt, one out of rounds gets goalRoundsPerHandoff
   * more, and a stopped one (paused, blocked, disarmed) is resumed. 「继续」 and a round-limit extension both use it.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} entry - the worker's session entry.
   * @param {string} why - for the audit.
   * @returns {boolean} whether the goal now runs.
   */
  reviveWorkerGoal(chain, store, entry, why) {
    const found = this.workerGoalOf(entry)
    if (found === undefined) return false
    const { goals, agent, view } = found
    if (view.phase === 'complete') {
      this.seedClusterWorkerGoal(chain, store, agent.id, undefined)
      const goalId = store.readChain(chain.chainId)?.sessions.find(session => session.sessionId === agent.id)?.goalId
      if (goalId === view.id) return false
      this.record(store, chain.chainId, { kind: 'goal.rebuilt', actor: 'system', detail: { sessionId: agent.id, from: view.id, goalId, why } })
      return true
    }
    if (view.phase === 'active' && view.activation === 'armed') return true
    let ref = { id: view.id, revision: view.revision }
    let rounds = view.maxGoalRounds
    try {
      if (view.roundsStarted >= view.maxGoalRounds) {
        rounds = view.roundsStarted + this.config.goalRoundsPerHandoff
        const edited = goals.edit(agent, ref, { maxGoalRounds: rounds })
        ref = { id: edited.id, revision: edited.revision }
      }
      goals.resume(agent, ref)
    } catch (error) {
      // H06: refused while DSH publishes one of the session's events: the next look tries again.
      this.warn(`could not resume the goal of worker ${agent.id}: ${error instanceof Error ? error.message : String(error)}`)
      this.scheduleEvaluate(agent.id, 2000)
      return false
    }
    if (entry.goalPausedByRelay === true) {
      store.update(chain.chainId, record => {
        const target = record.sessions.find(session => session.sessionId === agent.id)
        if (target !== undefined) delete target.goalPausedByRelay
      })
    }
    const stats = this.statsFor(agent.id)
    stats.driverStop = null
    stats.resumeAfterTalk = false
    this.record(store, chain.chainId, { kind: 'goal.resumed', actor: 'system', detail: { sessionId: agent.id, goalId: view.id, why, rounds } })
    return true
  },

  /**
   * UI7: a worker that owns no unfinished feature any more and is not in a turn is retired, so the pane stops
   * counting it as a working session. Not at the moment its features go back: the wrap-up turn after that still
   * writes progress through relay tools, which refuse a retired session (`memberSession`).
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} entry - the worker's session entry.
   * @param {{ features: Array<object> }|undefined} [given] - features.json as the caller already read it.
   * @returns {boolean} whether it was retired now.
   */
  retireIdleWorker(chain, store, entry, given) {
    if (!this.isWorker(entry) || (entry.retiredAt !== null && entry.retiredAt !== undefined)) return false
    const agent = this.ctx.get('agents')?.get(entry.sessionId)
    if (agent !== undefined && (agent.status !== 'idle' || agent.hasWork === true)) return false
    const features = (given ?? store.readFeatures(chain.chainId))?.features
    if (!Array.isArray(features)) return false
    // GitHub #96: a pass held on other sessions' work needs nothing more of it: the plugin runs it again, the head hears.
    const heldPasses = store.readChain(chain.chainId)?.heldPasses ?? {}
    if (features.some(feature => feature.assignedSessionId === entry.sessionId && !feature.passes && heldPasses[feature.id] === undefined)) return false
    // Returned when it handed work back (pressure or a reclaim), done when all it was given passed.
    const handedBack = store.readAudit(chain.chainId, 1000).some(record => (record.kind === 'delegation.returned' || record.kind === 'delegation.reclaimed')
      && record.detail?.sessionId === entry.sessionId && (record.detail.features?.length ?? 0) > 0)
    const reason = handedBack ? 'returned' : 'done'
    const now = new Date().toISOString()
    store.update(chain.chainId, record => {
      const own = record.sessions.find(session => session.sessionId === entry.sessionId)
      if (own !== undefined && (own.retiredAt === null || own.retiredAt === undefined)) {
        own.retiredAt = now
        own.retireReason = reason
      }
    })
    entry.retiredAt = now
    entry.retireReason = reason
    this.record(store, chain.chainId, { kind: 'worker.retired', actor: 'system', detail: { sessionId: entry.sessionId, reason } })
    try {
      this.cancelAgent(agent, `worker retired (${reason})`)
    } catch (error) {
      this.warn(`could not close the retired worker ${entry.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return true
  },

  /**
   * UI11: a delegated worker that stopped while it still owns open features is nudged once it has been idle for
   * `stallMinutes`. Relay owns continuation. A worker whose query ended (a closed process, a
   * relayd restart) would otherwise wait forever. Bounded by `maxAutoContinues` per session, like the head.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {object} entry - the worker's session entry.
   * @param {object|undefined} agent - the live worker.
   * @param {{ features: Array<object> }|undefined} [given] - features.json as the caller already read it.
   * @returns {void}
   */
  maybeContinueWorker(chain, store, entry, agent, given) {
    const driver = this.ctx.get('goals')
    // Native goal-round-driver drives every worker that has a goal; the plugin's
    // own nudge is only the legacy fallback on hosts without the goals service.
    if ((typeof driver?.create === 'function' && typeof driver?.get === 'function') || !this.config.autoContinue || chain.status !== 'active') return
    if (!this.isWorker(entry) || (entry.retiredAt !== null && entry.retiredAt !== undefined)) return
    if (agent === undefined || agent.status !== 'idle' || agent.hasWork === true) return
    // A worker that reported a blocker waits for its answer (the head, or a human's clear), not for a nudge.
    if (entry.blocker !== null && entry.blocker !== undefined) return
    if (chain.untold?.some(item=>item.to===entry.sessionId))return
    const stats = this.statsFor(entry.sessionId)
    if (this.isUserInterrupted(chain, entry.sessionId)) return
    if (stats.wrapupSentAt !== 0) return
    this.hydrateContinues(store, chain.chainId, entry.sessionId, stats, true)
    const features = (given ?? store.readFeatures(chain.chainId))?.features ?? []
    const owned = this.readyWorkerFeatures(chain,features,entry.sessionId)
    if (owned.length === 0) {
      stats.retryAt=0
      return
    }
    // The budget counts nudges in a row without progress: one of its features that passed since starts it again.
    const passedOwn = features.filter(feature => feature.assignedSessionId === entry.sessionId && feature.passes === true).length
    if (stats.progressMark !== undefined && passedOwn > stats.progressMark) {
      stats.autoContinues = 0
      stats.continueLimitNoted = false
    }
    stats.progressMark = passedOwn
    const now = Date.now()
    if (!(stats.idleSince > 0)) stats.idleSince = now
    // UI12: the turn ended to wait for its own background work, which wakes it.
    if (agent.waiting > 0 || agent.codexSuspended || agent.dispatchError) return
    // Review of #99: the head's backoff (1, 2, 5, then 15 minutes, never past stallMinutes), not stallMinutes each time:
    // a worker that stopped with features open idled a quarter of an hour before its first nudge.
    const step = Math.min(this.config.stallMinutes, CONTINUE_BACKOFF_MINUTES[Math.min(stats.autoContinues, CONTINUE_BACKOFF_MINUTES.length - 1)])
    const delay = stats.afterReply ? Math.min(5000,step * 60_000) : step * 60_000
    stats.retryAt = stats.idleSince+delay
    const wait = delay - (now - stats.idleSince)
    if (wait > 0) {
      this.scheduleEvaluate(entry.sessionId, wait)
      return
    }
    if (stats.autoContinues >= this.config.maxAutoContinues) {
      if (!stats.continueLimitNoted) {
        stats.continueLimitNoted = true
        this.record(store, chain.chainId, { kind: 'session.continue-limit', actor: 'system', detail: { sessionId: entry.sessionId, continues: stats.autoContinues } })
        // K17: the worker stops here; its features would wait unseen. The head is told, and decides.
        const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
        try {
          this.notifyAgent(head, `<relay_worker_stalled>\nWorker session ${entry.sessionId} of chain ${chain.chainId} was nudged ${stats.autoContinues} times (the limit) and still has ${owned.map(feature => feature.id).join(', ')} not passing; it is no longer nudged. Take them back with relay_control action=reclaim sessionId=${entry.sessionId} and work them (a worktree group's features in its worktree: relay_status groups) or delegate them again, or let a human decide.\n</relay_worker_stalled>`)
        } catch (error) {
          this.warn(`could not tell the head that worker ${entry.sessionId} stalled: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return
    }
    const continueText = relayMessage(renderWorkerContinuePrompt({ chain, truthDir: join(store.truthDir, chain.chainId), features: owned, rulings: chain.standingRulings?.text }))
    try {
      agent.followup(continueText)
    } catch (error) {
      this.warn(`could not queue the continue prompt for worker ${entry.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    stats.afterReply = false
    stats.retryAt=0
    // #116 8.6: how long it sat idle before this nudge, so the cost of the backoff can be read from the audit.
    const idleMs = now - stats.idleSince
    stats.autoContinues += 1
    stats.idleSince = 0
    this.record(store, chain.chainId, { kind: 'session.continued', actor: 'system', detail: { feature: owned[0].id, count: stats.autoContinues, sessionId: entry.sessionId, promptChars: continueText.length, idleMs } })
  },

  readyWorkerFeatures(chain,features,sessionId) {
    const held=this.heldForHuman(chain,{features})
    const passing=new Set(features.filter(f=>f.passes).map(f=>f.id))
    return features.filter(f=>f.assignedSessionId===sessionId && !f.passes &&
      !held.has(f.id) && chain.heldPasses?.[f.id]===undefined &&
      (f.dependsOn ?? []).every(id=>passing.has(id)))
  },

  /**
   * K36: send a delegated worker its continue prompt now, without waiting for stallMinutes. A human's press
   * (the panel) also gives it a fresh continue budget; the head may ask through relay_control action=continue.
   * @param {{ agent?: object, chainId?: string, sessionId: string, actor?: string }} input - who asks and for which worker.
   * @returns {{ chainId: string, sessionId: string, sent: boolean, reason?: string, features?: Array<string> }} outcome.
   */
  continueWorker({ agent, chainId, sessionId, actor, note }) {
    const { chain, store } = agent === undefined ? this.findChain(chainId) : this.resolveChain(agent, chainId)
    if (agent !== undefined) this.assertWriter(chain, agent)
    const entry = chain.sessions.find(session => session.sessionId === sessionId)
    if (entry === undefined || !this.isWorker(entry)) throw new RelayError(RELAY_CODES.invalid, `${sessionId} is not a delegated worker of chain ${chain.chainId}`)
    if (entry.retiredAt !== null && entry.retiredAt !== undefined) return { chainId: chain.chainId, sessionId, sent: false, reason: 'retired' }
    if (chain.status !== 'active') return { chainId: chain.chainId, sessionId, sent: false, reason: `the chain is ${chain.status}` }
    const live = this.ctx.get('agents')?.get(sessionId)
    // H05: a worker nobody opened since a restart is loaded first; loaded, its goal goes on (the panel's press waits for it).
    if (live === undefined) {
      void this.reviveSession(chain.chainId, sessionId)
      return { chainId: chain.chainId, sessionId, sent: false, loading: true, reason: 'loading the session in the DSH Host; its goal goes on once it is loaded' }
    }
    if (live.status !== 'idle' || live.hasWork === true || live.codexSuspended || live.waiting>0) return { chainId: chain.chainId, sessionId, sent: false, reason: 'already working' }
    this.clearUserInterrupt(sessionId, chain, store)
    const features=store.readFeatures(chain.chainId)?.features ?? []
    const owned=this.readyWorkerFeatures(chain,features,sessionId)
    if (owned.length === 0) return { chainId: chain.chainId, sessionId, sent: false, reason: 'no open features' }
    const stats = this.statsFor(sessionId)
    // K51: its context is nearly full; its features go back to the head instead.
    this.hydrateContinues(store, chain.chainId, sessionId, stats, true)
    if (stats.returning === true) return { chainId: chain.chainId, sessionId, sent: false, reason: 'returning its features after its wrap-up' }
    // GitHub #82 C4: the head's answer to a worker blocked on it goes with the prompt, and the blocker it answers goes.
    const answer = typeof note === 'string' ? note.trim() : ''
    if (answer.length > 4000) throw new RelayError(RELAY_CODES.invalid, 'note is at most 4000 characters')
    if(chain.untold?.some(item=>item.to===sessionId)){
      this.scheduleEvaluate(sessionId,0)
      return {chainId:chain.chainId,sessionId,sent:false,reason:'有待投递的回复，请等待会话接收'}
    }
    const answered = answer.length > 0 && entry.blocker?.who === 'model' && entry.blocker.kind !== 'external' && !entry.blocker.userWords
    if (entry.blocker && !answered) {
      const reason = entry.blocker.who==='model' && entry.blocker.kind!=='external' && !entry.blocker.userWords
        ? '等待主线程提供答复，请填写 note' : '等待本人处理，请在阻塞卡上回复或解除阻塞'
      return {chainId:chain.chainId,sessionId,sent:false,reason}
    }
    if (agent === undefined) {
      stats.autoContinues = 0
      stats.continueLimitNoted = false
    }
    const continueText = relayMessage([
      renderWorkerContinuePrompt({ chain, truthDir: join(store.truthDir, chain.chainId), features: owned, rulings: chain.standingRulings?.text }),
      ...(answer.length > 0 ? ['', '<relay_head_answer>', answer, '</relay_head_answer>'] : []),
    ].join('\n'))
    live.followup(continueText)
    if (answered) {
      store.update(chain.chainId, (record) => {
        const session = record.sessions.find(item => item.sessionId === sessionId)
        if (session !== undefined) session.blocker = null
      })
      this.record(store, chain.chainId, { kind: 'worker.answered', actor: agent?.session?.id ?? actor ?? 'human', detail: { sessionId, blocker: entry.blocker.action, answer: answer.slice(0, 500) } })
      this.syncWorkerGoal(store.readChain(chain.chainId) ?? chain, store, { ...entry, blocker: null })
      this.pumpQueued?.()
    }
    // H07: its goal goes back to work too (more rounds when they ran out), so the worker goes on past this one turn; a
    // human's press also starts its round extensions again.
    if (agent === undefined) stats.roundExtensions = 0
    const current = store.readChain(chain.chainId) ?? chain
    this.reviveWorkerGoal(current, store, current.sessions.find(session => session.sessionId === sessionId) ?? entry, 'continue')
    stats.afterReply = false
    stats.retryAt=0
    stats.idleSince = 0
    this.record(store, chain.chainId, { kind: 'session.continued', actor: actor ?? agent?.session?.id ?? 'human', detail: { feature: owned[0].id, sessionId, manual: true, promptChars: continueText.length } })
    return { chainId: chain.chainId, sessionId, sent: true, features: owned.map(feature => feature.id), ...(answer.length > 0 ? { answered } : {}) }
  },

  /**
   * #116 6.5 (as Orca lets a coordinator answer its workers' permission prompts): with `headApprovesWorkers` on, a
   * worker's tool call waiting for approval is told to the head of its chain, which may answer it with relay_control
   * action=approve|deny. Off, nothing changes. The panel and Feishu answer it as before, whichever comes first; a
   * question the worker asks goes to the human only.
   * @param {{ id: string, relayId: string, tool: string, title?: string, description?: string, input?: unknown }} approval - the waiting call, as the DSH approval bridge queued it.
   * @returns {boolean} whether the head was told.
   */
  tellHeadOfApproval(approval) {
    if (this.config.headApprovesWorkers !== true || approval?.purpose !== 'worker' || HUMAN_ONLY_TOOLS.includes(approval.tool)) return false
    const member = this.membershipForSession(approval.relayId)
    if (member === undefined || member === null) return false
    const { chain, store } = member
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    if (head === undefined) return false
    // E04d (P27): a head a person stopped is away this time: the panel and Feishu answer the call, and nothing wakes it.
    if (head.status === 'idle' && this.heldForPerson(chain.currentSessionId)) return false
    let input = ''
    try { input = JSON.stringify(approval.input ?? null) } catch { input = String(approval.input) }
    head.followup(relayMessage([
      '<relay_worker_approval>',
      `Worker ${approval.relayId} of chain ${chain.chainId} waits for approval of ${approval.tool}${approval.title ? `: ${String(approval.title).slice(0, 300)}` : ''}.`,
      ...(approval.description ? [`Why: ${String(approval.description).slice(0, 500)}`] : []),
      // Review of 6.5: an approval runs the whole input, so a cut one says so and is left to a human.
      input.length > 1500 ? `Input (cut at 1500 of ${input.length} characters; the rest runs too: deny it and leave it to a human): ${input.slice(0, 1500)}` : `Input: ${input}`,
      `Answer it with relay_control action=approve or action=deny, approvalId=${approval.id} (with deny, note says why, for the worker).`,
      'Approve only what the worker\'s own features need and the chain\'s rules allow. Deny anything that touches production data, credentials, the main branch, a deploy or release, or someone\'s real account, and leave that to a human (raise a blocker if the chain cannot go on without it). A human may answer it first in the panel or Feishu.',
      '</relay_worker_approval>',
    ].join('\n')))
    this.record(store, chain.chainId, { kind: 'approval.told-head', actor: 'host', detail: { approvalId: approval.id, sessionId: approval.relayId, tool: approval.tool } })
    return true
  },

  /**
   * #116 6.5: the head's answer to a tool call one of its chain's workers waits on. Only with `headApprovesWorkers` on,
   * only a worker of the caller's own chain, never a question (that is the human's), and never a remembered rule.
   * @param {{ agent: object, chainId?: string, approvalId: string, allow: boolean, note?: string }} input - who answers what.
   * @returns {{ chainId: string, approvalId: string, allow: boolean, decided: true }} outcome.
   */
  decideWorkerApproval({ agent, chainId, approvalId, allow, note }) {
    const { chain, store } = this.resolveChain(agent, chainId)
    this.assertWriter(chain, agent)
    if (this.config.headApprovesWorkers !== true) throw new RelayError(RELAY_CODES.invalid, 'headApprovesWorkers is off: a human answers workers\' tool calls in the panel or Feishu')
    if (typeof approvalId !== 'string' || approvalId.length === 0) throw new RelayError(RELAY_CODES.invalid, 'approvalId is required')
    const waiting = (this.workerApprovals?.pending() ?? []).find(item => item.id === approvalId)
    if (waiting === undefined) throw new RelayError(RELAY_CODES.invalid, `no tool call waits as ${approvalId} (answered already, or its session stopped)`)
    const owner = chain.sessions.find(session => session.sessionId === waiting.relayId)
    if (owner === undefined || !this.isWorker(owner)) throw new RelayError(RELAY_CODES.invalid, `${approvalId} is not a tool call of a worker of chain ${chain.chainId}`)
    if (HUMAN_ONLY_TOOLS.includes(waiting.tool)) throw new RelayError(RELAY_CODES.invalid, `${waiting.tool} is answered by a human (a question)`)
    const said = typeof note === 'string' ? note.trim().slice(0, 1000) : ''
    if (!this.workerApprovals.decide(approvalId, allow === true, allow === true ? undefined : (said || 'the chain\'s head refused it'))) {
      throw new RelayError(RELAY_CODES.invalid, `${approvalId} was answered meanwhile`)
    }
    this.record(store, chain.chainId, { kind: 'approval.decided-by-head', actor: agent.session?.id ?? 'head', detail: { approvalId, sessionId: waiting.relayId, tool: waiting.tool, allow: allow === true, ...(said === '' ? {} : { note: said }) } })
    return { chainId: chain.chainId, approvalId, allow: allow === true, decided: true }
  },

  /**
   * K40: the features a session reported done that still wait for a human (an unapproved command, an open
   * proposal); answered ones are forgotten here. GitHub #34: a feature with an open verify proposal waits too, reported
   * done or not: it cannot pass before a human decides which command proves it.
   * @param {object} chain - chain record.
   * @param {{ features: Array<object> }} document - its features.
   * @returns {Set<string>} the waiting feature ids.
   */
  heldForHuman(chain, document) {
    const proposed = this.verifyProposalsOf(chain, document).map(entry => entry.id)
    const asked = this.awaitingHuman.get(chain.chainId)
    if (asked === undefined || asked.size === 0) return new Set(proposed)
    const open = new Set([
      ...this.commandsOf(chain.chainId, document).commands.filter(entry => !entry.approved && !entry.deferred).flatMap(entry => entry.features),
      ...proposed,
    ])
    for (const id of [...asked]) if (!open.has(id)) asked.delete(id)
    return new Set([...asked, ...proposed])
  },

  /**
   * K36: after a human answered something in the panel, idle workers with open features go on at once.
   * @param {string} chainId - chain.
   * @param {string} why - what the human did, for the audit.
   * @returns {Array<string>} the workers woken.
   */
  wakeWorkers(chainId, why) {
    let chain
    try {
      chain = this.findChain(chainId).chain
    } catch {
      return []
    }
    // K40: the head is looked at again now, its back-off forgotten: what it waited on may be answered.
    if (typeof chain.currentSessionId === 'string') {
      this.statsFor(chain.currentSessionId).continueSignature = undefined
      this.scheduleEvaluate(chain.currentSessionId, 0)
    }
    const woken = []
    for (const entry of chain.sessions) {
      if (!this.isWorker(entry) || (entry.retiredAt !== null && entry.retiredAt !== undefined)) continue
      // One still waiting on its own question is not woken by an answer to another.
      if (entry.blocker !== null && entry.blocker !== undefined) continue
      try {
        if (this.continueWorker({ chainId, sessionId: entry.sessionId, actor: `human:${why}` }).sent) woken.push(entry.sessionId)
      } catch (error) {
        this.warn(`could not wake worker ${entry.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return woken
  },

  /**
   * UI13: the continuation count lives in memory; after a relayd restart it is rebuilt from the audit log, so the
   * `maxAutoContinues` budget is not handed out again. A head counts the continues sent since it became the head
   * (or since a continue-limit blocker was cleared); a worker counts those addressed to it.
   * @param {import('./chain-store.js').ChainStore} store - the chain's store.
   * @param {string} chainId - chain id.
   * @param {string} sessionId - the session.
   * @param {object} stats - its supervisor state.
   * @param {boolean} worker - whether it is a delegated worker.
   * @returns {void}
   */
  hydrateContinues(store, chainId, sessionId, stats, worker) {
    if (stats.continuesHydrated === true) return
    stats.continuesHydrated = true
    let count = 0
    try {
      for (const record of store.readAudit(chainId, 5000)) {
        // K51: a worker in the middle of its return when Host restarted is not sent back to work (`successor`: one that
        // was in the middle of a UI15 succession when the plugin was updated is returned the same way).
        if (worker && record.kind === 'delegation.returned' && record.detail?.sessionId === sessionId && (record.detail.split === true || record.detail.successor === true)) {
          stats.returning = true
          if (stats.wrapupSentAt === 0) stats.wrapupSentAt = Date.parse(record.at) || Date.now()
        }
        const action = record.detail?.action
        if (record.kind === 'blocker.cleared' && typeof action === 'string' && action.startsWith(CONTINUE_LIMIT_BLOCKER_PREFIX)) count = 0
        else if (!worker && (record.kind === 'handoff.completed' || record.kind === 'handoff.takeover')) count = 0
        // Only nudges in a row without progress count: a pass (any, for the head; its own, for a worker) starts again.
        else if (record.kind === 'feature.passed' && (!worker || record.actor === sessionId)) count = 0
        else if (record.kind === 'session.continued') {
          const to = record.detail?.sessionId
          if (worker ? to === sessionId : to === undefined) count += 1
        }
      }
    } catch {
      return
    }
    if (count > stats.autoContinues) stats.autoContinues = count
  },

  /**
   * Reconcile the goals of every worker of a chain after something that can change the chain's status or
   * who owns which feature. Reads the chain again, so the caller may hold an older record.
   * @param {object} chain - chain record, for the identity.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} [caller] - the session making the call, never retired here.
   * @returns {void}
   */
  syncWorkerGoals(chain, store, caller) {
    try {
      const current = store.readChain(chain.chainId)
      if (current === undefined) return
      const document = store.readFeatures(chain.chainId)
      for (const entry of current.sessions) {
        if (this.isWorker(entry) && (entry.retiredAt === null || entry.retiredAt === undefined)) {
          this.syncWorkerGoal(current, store, entry, document)
          const stats = this.statsFor(entry.sessionId)
          this.hydrateContinues(store, current.chainId, entry.sessionId, stats, true)
          const live = this.ctx.get('agents')?.get(entry.sessionId)
          // K51: a worker whose wrap-up ended while the chain was paused returns its features at the resume.
          if (entry.sessionId !== caller && stats.returning === true) {
            this.returnWorker(current, store, entry, live)
          } else if (entry.sessionId !== caller && !this.retireIdleWorker(current, store, entry, document)) {
            this.maybeContinueWorker(current, store, entry, this.ctx.get('agents')?.get(entry.sessionId), document)
          }
        }
        // M22: a retired worker is stopped once, when it is retired (retireIdleWorker, the handoff); a person who talks
        // in its window afterwards gets the whole answer, not a turn cancelled at every sync.
      }
      // OPT15: a feature review opened before Host restarted has no timeout or queue any more: let it go, and
      // review its feature again if it still passes. One whose prompt the restart sent again runs on: it is kept.
      const orphans = current.sessions.filter(entry => typeof entry.featureReview === 'string' && (entry.retiredAt === null || entry.retiredAt === undefined) && !this.featureReviewWaits.has(entry.sessionId))
      if (orphans.length > 0) {
        for (const orphan of orphans) {
          if (this.ctx.get('sessionController')?.busy?.(orphan.sessionId) === true) {
            this.adoptFeatureReview(store, current.chainId, orphan)
            continue
          }
          this.retireFeatureReviewer(store, current.chainId, orphan.sessionId, 'feature-review-orphaned')
          this.record(store, current.chainId, { kind: 'feature-review.orphaned', actor: 'system', detail: { id: orphan.featureReview, sessionId: orphan.sessionId } })
          const feature = document?.features.find(candidate => candidate.id === orphan.featureReview)
          if (feature?.passes === true && this.config.featureReview && this.config.independentReview) void this.queueFeatureReview(current.chainId, feature.id)
        }
      }
      this.requeueOwedReviews(store.readChain(current.chainId) ?? current, store, document)
      // GitHub #95: delegations a Host before this one queued are tried again by this one.
      if ((current.delegationQueue ?? []).length > 0) this.scheduleDelegationRetry(current.chainId)
      // GitHub #96: and the passes held on other sessions' work.
      if (Object.keys(current.heldPasses ?? {}).length > 0) this.scheduleHeldPassRetry(current.chainId)
    } catch (error) {
      this.warn(`could not sync the worker goals of chain ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },
}
