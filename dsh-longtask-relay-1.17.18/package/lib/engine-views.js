/**
 * OPT27: RelayEngine methods for the views and lookups the pane and the tools read (status, detail, sessions, documents, audit, diff, recall), and raising a chain's handoff limit.
 * Moved out of engine.js unchanged; engine.js installs them on RelayEngine.prototype, so `this` is the engine.
 * Import lib/engine.js, never this module on its own: the two import each other, and engine.js must load first.
 */
import { sessionLimit } from './machine.js'
import { AFTERCARE_FIELDS } from './aftercare.js'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { RELAY_CODES, RelayError, coverageAccepted, featureProgress, isChainId } from './chain-store.js'
import { evidenceGaps } from './continuity.js'
import { commandRef } from './approval-ref.js'
import { estimateChain } from './estimate.js'
import { DIFF_LIMIT, diffSince } from './worktree.js'
import { displayRole, chainSummary, overlapPath, workspaceKey, claimsOf, isGateCommand, readAgainOnce, contentStamp, HANDOFF_LIMIT_ACTION, diskSeen, rulingSeen, inboxHolds } from './engine.js'
import { estimatedChainCostNano, estimatedSessionCostNano } from './pricing.js'
import { isProposalGuidanceBlocker } from './approval-guidance.js'
import { resolveVerify, textOnlyVerify, verifyScripts } from './verify.js'
import { headQuestionsOf } from './head-questions.js'

/** DSH #6 L17: how many logs of old finished chains one answer reads for the time they ended. */
const FINISH_TIME_READS = 5

/**
 * F17: what a human may do to a chain right now, from the same conditions the Host's action handlers check:
 * setPaused/deleteChain/mergeGroup/relaunchGroup/acceptCoverage/setVerify and the tamper guard that refuses
 * every write to a chain whose truth source changed outside the plugin. The panel reads these fields from the
 * status row and the detail, so a button is offered or refused exactly when the Host would accept the action.
 * @param {object} chain - chain record (or its sealed copy).
 * @param {{ tamper?: object|null, features?: Array<object>, finishing?: boolean, busy?: boolean, running?: boolean, truthMissing?: boolean }} [state] - what the caller read for this chain.
 * @returns {{ canPause: boolean, canDelete: boolean, canMergeGroups: Record<string, boolean>, canRelaunchGroups: Record<string, boolean>, coverageEditable: boolean, verifyEditable: boolean }} capabilities.
 */
export function chainCapabilities(chain, { tamper = null, features = [], finishing = false, busy = false, running = false, truthMissing = false } = {}) {
  const status = String(chain?.status ?? '')
  const tampered = tamper !== null && tamper !== undefined
  const settled = (status === 'active' || status === 'paused') && !tampered && !finishing
  const open = settled && !busy
  const list = Array.isArray(features) ? features : []
  const byId = new Map(list.map(feature => [feature.id, feature]))
  const plan = chain?.launchPlan
  const groups = Array.isArray(plan?.groups) ? plan.groups : []
  const canMergeGroups = {}
  const canRelaunchGroups = {}
  for (const result of Array.isArray(plan?.results) ? plan.results : []) {
    const group = groups.find(entry => entry.id === result.id)
    const ids = Array.isArray(group?.features) ? group.features : []
    // DSH #6 L15: the merge itself waits for a busy chain (mergeGroup, K21); the press is not refused for it.
    canMergeGroups[result.id] = settled
      && group?.isolation === 'worktree'
      && result.launched === true
      && typeof result.worktree?.path === 'string'
      && result.merge?.status !== 'merged'
      && ids.every(id => byId.get(id)?.passes === true)
    const taken = ids.some((id) => {
      const feature = byId.get(id)
      return feature === undefined || feature.passes === true
        || (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0)
    })
    canRelaunchGroups[result.id] = open
      && chain?.mode === 'cluster'
      && group !== undefined
      && result.launched === false
      && result.waiting !== true
      && !taken
  }
  // acceptCoverage and setVerify refuse reviewing/awaiting_acceptance/done (failed is allowed); the tamper guard
  // refuses every write, so the same edits are locked on a tampered chain too.
  const contentEditable = !tampered && !['reviewing', 'awaiting_acceptance', 'done'].includes(status)
  return {
    canPause: !tampered && !finishing && ['active', 'initializing', 'paused', 'reviewing'].includes(status),
    canDelete: !finishing && !busy && !running && (tampered || truthMissing || !['active', 'initializing', 'reviewing'].includes(status)),
    canMergeGroups,
    canRelaunchGroups,
    coverageEditable: contentEditable,
    verifyEditable: contentEditable,
  }
}

export const viewMethods = {
  /**
   * F17: the capabilities of one chain as the panel should see them.
   * @param {object} chain - chain record.
   * @param {{ tamper?: object|null, document?: object, truthMissing?: boolean }} [state] - what the caller already read.
   * @returns {ReturnType<typeof chainCapabilities>} capabilities.
   */
  capabilitiesOf(chain, { tamper = null, document, truthMissing = false } = {}) {
    const agents = this.ctx.get('agents')
    const running = (Array.isArray(chain.sessions) ? chain.sessions : [])
      .some(session => agents?.get(session.sessionId)?.status === 'running')
    return chainCapabilities(chain, {
      tamper,
      features: document?.features ?? [],
      finishing: this.finishingChains.has(chain.chainId),
      busy: this.busyChains.has(chain.chainId),
      running,
      truthMissing,
    })
  },

  /** GitHub #129: this computer, the session cap it leads to, and the verify commands that run or wait for room on it. */
  machineView() {
    const set = this.config.maxConcurrentSessions
    return { ...this.gate.view(), sessionLimit: sessionLimit(set, this.gate.machine), ...(set === 0 ? { sessionLimitAuto: true } : {}) }
  },

  /**
   * Estimated cost of a chain in integer nano-CNY at the current configured
   * rates, computed from its token buckets so a price change reprices the new
   * model's usage too. Legacy chains add their frozen old estimates.
   */
  estimatedCostNanoCny(chain) {
    return estimatedChainCostNano(chain, this.config)
  },
  /** Estimated cost of one session of the chain in integer nano-CNY. */
  sessionEstimatedCostNanoCny(chain, sessionId) {
    return estimatedSessionCostNano(chain, sessionId, this.config)
  },

  /**
   * A feature review's reading evidence belongs to the pass it judged. Once the
   * feature is reopened or passes again on another verification, hide it.
   */
  reviewEvidenceOf(chain, feature) {
    const evidence = chain.reviewEvidence?.[feature?.id]
    if (evidence === undefined) return undefined
    if (feature?.passes !== true) return undefined
    if (evidence.verification === 'relay' && feature.verification === undefined) return undefined
    if (evidence.verificationAt !== undefined && evidence.verificationAt !== (feature.verification?.at ?? null)) return undefined
    return evidence
  },

  /**
   * File signature the panel payload was built from.
   * Chain records and the host index change on every write, so their content is
   * enough to detect a stale cache without reading features.json again. The
   * records are small; their mtimes cannot be used, see `contentStamp`.
   * @returns {string} signature.
   */
  statusSignature() {
    const parts = [contentStamp(this.chainIndex.file)]
    for (const [truthDir, store] of this.stores) {
      parts.push(truthDir)
      let ids = []
      try {
        ids = store.listChainIds()
        parts.push(contentStamp(join(truthDir, 'index.json')))
      } catch {
        parts.push('0')
      }
      for (const chainId of ids) {
        let chainFile
        try {
          chainFile = store.paths(chainId).chain
        } catch {
          parts.push(`${chainId}:0`)
          continue
        }
        parts.push(`${chainId}:${contentStamp(chainFile)}`)
      }
    }
    return parts.join('|')
  },

  /**
   * What the panel shows about one chain session.
   * The list, the chain detail, and the session tabs all read this, so a
   * session cannot show three different peaks. The peak counts the live
   * reading as well: the in-memory peak is lost on a plugin reload.
   * @param {object} session - session entry from the chain record.
   * @returns {object} snapshot.
   */
  sessionSnapshot(session) {
    const live = this.ctx.get('agents')?.get(session.sessionId)
    const stats = this.stats.get(session.sessionId)
    const pressure = live === undefined ? { tokens: 0, window: 0, ratio: 0 } : this.pressure(live.session)
    const contextBreakdown = live === undefined ? null : this.contextBreakdownOf(live.session)
    return {
      sessionId: session.sessionId,
      role: displayRole(session),
      index: session.index,
      parentSessionId: session.parentSessionId ?? null,
      joinedAt: session.joinedAt ?? null,
      retiredAt: session.retiredAt ?? null,
      retireReason: session.retireReason ?? null,
      loaded: live !== undefined,
      running: live?.status === 'running',
      compactions: stats?.compactions ?? session.compactions ?? 0,
      peakRatio: Number(Math.max(stats?.peakRatio ?? 0, session.peakPressureRatio ?? 0, pressure.ratio).toFixed(3)),
      pressureRatio: Number(pressure.ratio.toFixed(3)),
      pressureTokens: pressure.tokens,
      contextWindow: pressure.window,
      // P37: the session's own wrap-up and handoff lines (under the host's compaction line), so the panel colours by them.
      ...(live === undefined ? {} : { wrapupRatio: Number(pressure.wrapupRatio.toFixed(3)), handoffRatio: Number(pressure.handoffRatio.toFixed(3)) }),
      ...(contextBreakdown === null ? {} : { contextBreakdown }),
      blocker: session.blocker ?? null,
    }
  },

  /**
   * What the panel needs to know about the chain's current session beyond its
   * snapshot: its goal, whether it is in plan mode, and whether the plugin is
   * holding or pausing the goal. The panel reads this to explain a chain that
   * looks stuck (plan mode, held goal) and to show the shared round budget.
   * @param {object} chain - chain record.
   * @returns {{ goal: object|null, planMode: boolean, goalHeld: boolean, goalPausedByRelay: boolean }} head state.
   */
  headState(chain) {
    const goalPausedByRelay = chain.goalPausedByRelay !== null && chain.goalPausedByRelay !== undefined
    const agent = this.ctx.get('agents')?.get(chain.currentSessionId)
    if (agent === undefined) return { goal: null, planMode: false, goalHeld: false, goalPausedByRelay }
    const goal = this.goalViewOf(agent)
    return {
      goal,
      planMode: this.planActive(agent),
      goalHeld: goal !== null && goal.phase === 'active' && goal.activation === 'disarmed' && this.isWrapping(chain),
      goalPausedByRelay,
    }
  },

  /**
   * K35: what a chain waits for a human to do: approve commands or proposals, accept partial coverage, merge
   * groups that are done, or clear an external blocker.
   * @param {object} chain - chain record.
   * @param {object|undefined} document - its features.
   * @param {() => { commands: Array<object> }} [commands] - the chain's `commandsOf`, when the caller reads it too (one read per view).
   * @returns {Array<'blocker'|'commands'|'verify-proposals'|'coverage'|'merge'>} the waits.
   */
  humanWaits(chain, document, commands = () => this.commandsOf(chain.chainId, document)) {
    const waits = []
    if (chain.blocker?.kind === 'external') waits.push('blocker')
    if (document === undefined) return waits
    if (this.config.pluginVerify && this.config.requireCommandApproval && commands().commands.some(entry => !entry.approved && !entry.deferred && (isGateCommand(entry) || entry.remote === true))) waits.push('commands')
    if (this.verifyProposalsOf(chain, document).length > 0) waits.push('verify-proposals')
    if (this.sourceReleasesOf(chain).length > 0) waits.push('source-releases')
    if (Object.keys(chain.reviewDisputes ?? {}).length > 0) waits.push('review-disputes')
    if (chain.projectDefaults?.status === 'pending') waits.push('project-defaults')
    if (chain.noBaseline?.status === 'pending') waits.push('no-baseline')
    // SB3/SB5: a baseline waiting for the human's confirmation holds the freeze (before the list is frozen a changed
    // baseline does too); after the freeze a changed baseline or new exclusions only hold the finish, so they count as
    // a wait once every feature passes (until then the head is at work).
    if (chain.sources != null && !['reviewing', 'awaiting_acceptance', 'done', 'failed'].includes(chain.status)) {
      const loaded = this.baselineFor(chain)
      const pending = loaded?.baseline === undefined ? null : this.sourcesConfirmation(chain, loaded.baseline, document)
      const frozen = this.fingerprints.get(chain.chainId) !== undefined || this.guard.armed(chain.chainId)
      if (pending === 'start' || (pending === 'baseline' && !frozen)
        || (pending !== null && document.features.length > 0 && document.features.every(feature => feature.passes === true))) waits.push('sources')
    }
    // #116 9.3 (GitHub #119): a partial pass whose feature review runs or waits in line is the review's to accept, not a human's yet.
    if (this.config.requireHumanAcceptedCoverage && document.features.some(feature => feature.passes === true && feature.coverage !== undefined && feature.coverage !== 'full' && !coverageAccepted(feature) && this.featureReviewPending?.has(`${chain.chainId}\n${feature.id}`) !== true)) waits.push('coverage')
    if (this.mergeGroupsPending(chain, document).length > 0) waits.push('merge')
    return waits
  },

  /**
   * Worktree groups finished and waiting for a human to merge. One rule feeds
   * the engine's `waitingOn` and the `mergesPending` count in `status()`, so the
   * panel's inbox and the sidebar/reminder badges agree on how many merge cards there are.
   * @param {object} chain - chain record.
   * @param {object|undefined} document - its features.
   * @returns {Array<object>} the pending `launchPlan.results` entries, in plan order.
   */
  mergeGroupsPending(chain, document) {
    if (document === undefined) return []
    const passing = new Set(document.features.filter(feature => feature.passes === true).map(feature => feature.id))
    const groups = new Map((chain.launchPlan?.groups ?? []).map(group => [group.id, group.features ?? []]))
    return (chain.launchPlan?.results ?? []).filter(item => item.launched === true && item.worktree !== undefined && item.merge?.status !== 'merged'
      && (groups.get(item.id) ?? []).length > 0 && (groups.get(item.id) ?? []).every(id => passing.has(id)))
  },

  /**
   * How long the chain head has been running without writing to its truth source.
   * A session blocked inside one long command or background job keeps the `running`
   * status and appends no checkpoints, so the chain looks live while nothing moves.
   * @param {object} chain - chain record.
   * @param {object|undefined} document - its features.
   * @param {Array<string>} [waits] - the chain's `humanWaits`, when the caller has them.
   * @returns {{ minutes: number }|null} the stall, or null when the head is not running or has progress.
   */
  stallOf(chain, document, waits) {
    if (chain.status !== 'active') return null
    // K35: a head that waits for the panel is not stuck.
    // GitHub #82 C10: an unmerged finished group is not a wait the head sits in (finish merges it): the head can still be stuck.
    if ((waits ?? this.humanWaits(chain, document)).some(wait => wait !== 'merge')) return null
    const agent = this.ctx.get('agents')?.get(chain.currentSessionId)
    if (agent === undefined || agent.status !== 'running') return null
    const written = Date.parse(chain.updatedAt)
    if (!Number.isFinite(written)) return null
    const active = Math.max(written, this.stats.get(chain.currentSessionId)?.lastEventAt ?? 0, this.recentActivity.get(chain.currentSessionId) ?? 0)
    const minutes = Math.floor((Date.now() - active) / 60000)
    return minutes >= this.config.stallMinutes ? { minutes } : null
  },

  /**
   * Paths this chain shares with another chain in the same workspace.
   * Scopes are file-level, so two chains touching one file conflict even when
   * they edit different functions; a feature that passes stops claiming, and a
   * chain that is done or failed is no longer building anything.
   * @param {object} chain - chain record.
   * @param {{ features?: Array<object> }|undefined} document - this chain's features.
   * @param {Map<string, object>} [peers] - what was read of the other chains, kept by a caller that asks for every chain
   *   in turn (`status`), so each chain's record and features are read once, not once per other chain.
   * @returns {Array<{ chainId: string, title: string, paths: Array<string>, features: { mine: Array<string>, other: Array<string> } }>} conflicts.
   */
  crossChainConflicts(chain, document, peers = new Map()) {
    const key = workspaceKey(chain.cwd)
    const mine = claimsOf(document, chain.cwd)
    if (key === null || mine.length === 0) return []
    this.ensureStores()
    const found = []
    for (const [, store] of this.stores) {
      let ids = []
      try {
        ids = store.listChainIds()
      } catch {
        continue
      }
      for (const otherId of ids) {
        if (otherId === chain.chainId) continue
        const slot = `${store.truthDir}\n${otherId}`
        let other = peers.get(slot)
        if (other === undefined) {
          const record = store.readChain(otherId)
          const building = record !== undefined && record.status !== 'done' && record.status !== 'failed'
          other = { key: building ? workspaceKey(record.cwd) : null, cwd: record?.cwd, title: record?.title, claims: undefined }
          peers.set(slot, other)
        }
        if (other.key !== key) continue
        const theirs = (other.claims ??= claimsOf(store.readFeatures(otherId), other.cwd))
        if (theirs.length === 0) continue
        const paths = []
        const mineIds = []
        const theirIds = []
        for (const a of mine) {
          for (const b of theirs) {
            const path = overlapPath(a.paths, b.paths)
            if (path === undefined) continue
            if (!paths.includes(path)) paths.push(path)
            if (!mineIds.includes(a.id)) mineIds.push(a.id)
            if (!theirIds.includes(b.id)) theirIds.push(b.id)
          }
        }
        // One entry per other chain: the panel names the chain once, with the
        // paths and features that collide.
        if (paths.length > 0) found.push({ chainId: otherId, title: other.title, paths, features: { mine: mineIds, other: theirIds } })
      }
    }
    return found
  },

  /** Make every truth directory the index knows about readable, as `status()` needs. */
  ensureStores() {
    let indexed = []
    try {
      indexed = this.chainIndex.entries()
    } catch (error) {
      this.warn(`cannot read the chain index: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    for (const entry of indexed) {
      if (!this.stores.has(entry.truthDir)) this.stores.set(entry.truthDir, this.storeFor(entry.truthDir))
    }
    return indexed
  },

  /**
   * Background jobs the chain still runs.
   * A session that started a long command as a job ends its turn and reports
   * `idle` while the job keeps working, so the agent status alone cannot tell
   * "nothing left to do" from "waiting on a job". Jobs of every session in the
   * chain count: one may outlive the session that started it.
   * @param {object} chain - chain record.
   * @returns {{ running: number, labels: Array<string> }|null} the running jobs, or null when there are none.
   */
  jobsOf(chain) {
    const registry = this.ctx.get('jobs')
    if (registry === undefined || typeof registry.list !== 'function') return null
    if (this.jobsObserved) {
      this.seedJobCache(registry)
      const ids = new Set((Array.isArray(chain.sessions) ? chain.sessions : []).map(session => session.sessionId))
      const labels = []
      let running = 0
      for (const job of this.jobsById.values()) {
        if (job.status !== 'running' && job.status !== 'stopping') continue
        if (typeof job.owner === 'string' && !ids.has(job.owner)) continue
        running += 1
        if (labels.length < 3) labels.push(job.label)
      }
      return running === 0 ? null : { running, labels }
    }
    const sessions = Array.isArray(chain.sessions) ? chain.sessions : []
    const ordered = [chain.currentSessionId, ...sessions.map(session => session.sessionId)]
    const seen = new Set()
    const labels = []
    let running = 0
    for (const sessionId of ordered) {
      let listed = []
      try {
        listed = registry.list(sessionId)
      } catch {
        // A session without a live agent is a normal case, not a reason to fail a read.
        continue
      }
      for (const job of listed) {
        if (job.status !== 'running' && job.status !== 'stopping') continue
        // An unowned job is listed for every caller, so count each id once.
        if (seen.has(job.id)) continue
        seen.add(job.id)
        running += 1
        if (labels.length < 3) labels.push(job.label)
      }
    }
    return running === 0 ? null : { running, labels }
  },

  /**
   * Attach the native jobs event stream so chain status reads use an incremental cache
   * instead of calling jobs.list for every session on every poll.
   * @param {object|undefined} registry - native jobs service.
   * @returns {(() => void)|undefined} disposer, or undefined when the registry has no events.
   */
  observeJobs(registry) {
    if (registry === undefined || registry === null || typeof registry.events?.subscribe !== 'function') return undefined
    let unsubscribe
    try {
      unsubscribe = registry.events.subscribe({ owners: 'all' }, event => this.noteJobEvent(event))
    } catch (error) {
      this.warn(`could not subscribe to native jobs events: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
    this.jobsObserved = true
    this.jobsSeeded = false
    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      if (this.jobsCleanup === dispose) {
        this.jobsCleanup = null
        this.jobsObserved = false
        this.jobsSeeded = false
        this.jobsById.clear()
      }
      try {
        if (typeof unsubscribe === 'function') unsubscribe()
      } catch {
        /* already disposed with the registry or agent context */
      }
    }
    this.jobsCleanup = dispose
    return dispose
  },

  /** Seed the jobs cache once for jobs that were already running when this Host loaded. */
  seedJobCache(registry) {
    if (this.jobsSeeded) return
    this.jobsSeeded = true
    const ids = new Set()
    for (const agent of this.ctx.get('agents')?.list?.() ?? []) {
      const id = agent?.id ?? agent?.session?.id
      if (typeof id === 'string') ids.add(id)
    }
    for (const [, store] of this.stores) {
      let chainIds = []
      try {
        chainIds = store.listChainIds()
      } catch {
        continue
      }
      for (const chainId of chainIds) {
        let chain
        try {
          chain = store.readChain(chainId)
        } catch {
          continue
        }
        for (const session of chain?.sessions ?? []) {
          if (typeof session.sessionId === 'string') ids.add(session.sessionId)
        }
      }
    }
    for (const id of ids) {
      let listed = []
      try {
        listed = registry.list(id)
      } catch {
        continue
      }
      for (const job of listed) {
        if (job?.id === undefined) continue
        if (job.status !== 'running' && job.status !== 'stopping') continue
        this.jobsById.set(job.id, this.jobView(job))
      }
    }
  },

  /** Normalize one native JobView into the fields chain status needs. */
  jobView(job) {
    const owner = typeof job.owner === 'string' ? job.owner : undefined
    const label = typeof job.label === 'string' && job.label.length > 0
      ? job.label
      : (typeof job.kind === 'string' && job.kind.length > 0 ? job.kind : 'job')
    return { id: job.id, ...(owner === undefined ? {} : { owner }), status: job.status, label: label.slice(0, 200) }
  },

  /**
   * Fold one native job lifecycle event into the jobs cache. A job that settles while its
   * relay session is idle wakes that session once with an informational notice, so waiting on a
   * long test/build does not need repeated goal-round polls.
   * @param {object} event - native JobEvent.
   * @returns {void}
   */
  noteJobEvent(event) {
    const job = event?.job
    if (job === undefined || job === null || job.id === undefined) return
    this.statusCache = null
    if (event.type === 'removed' || event.type === 'settled') {
      this.jobsById.delete(job.id)
      if (event.type === 'settled') this.noteJobSettled(job)
      return
    }
    if (event.type === 'registered' || event.type === 'progress' || event.type === 'stopping') {
      this.jobsById.set(job.id, this.jobView(job))
    }
  },

  /** Wake an idle relay session once when a background job it owns finishes. */
  noteJobSettled(job) {
    if (typeof job?.owner !== 'string') return
    const membership = this.membershipForSession(job.owner)
    if (membership === undefined) return
    const { chain } = membership
    const entry = chain.sessions.find(session => session.sessionId === job.owner)
    if (entry !== undefined && entry.retiredAt != null && entry.role !== 'reviewer' && (entry.parentSessionId ?? null) === null) {
      this.handOnJobEnd(membership, job)
      return
    }
    if (entry === undefined || (entry.retiredAt !== null && entry.retiredAt !== undefined)) return
    if (chain.status !== 'active' && chain.status !== 'initializing') return
    const agent = this.ctx.get('agents')?.get?.(job.owner)
    if (agent === undefined || agent.status !== 'idle') return
    if (inboxHolds(agent)) return
    const label = typeof job.label === 'string' && job.label.length > 0 ? job.label.slice(0, 120) : 'background job'
    const status = typeof job.status === 'string' ? job.status : 'settled'
    try {
      this.notifyAgent(agent, `<relay_job_settled>\nBackground job ${job.id} (${label}) settled with status ${status}. Read its output with job_output if you were waiting for it, then check the chain and continue.\n</relay_job_settled>`, { deliver: 'inject' })
    } catch (error) {
      this.warn(`could not tell ${job.owner} that job ${job.id} settled: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /**
   * H17 (drive-19): a job a retired head left running ended. DSH tells its owner, which would wake the retired head;
   * the plugin tells the chain's current head instead (with the end of the output, which only the owner may read) and
   * stops the turn the notice started on the retired head.
   * @param {{ chain: object, store: object }} membership - the owner's chain.
   * @param {object} job - the settled job's view.
   * @returns {void}
   */
  handOnJobEnd({ chain, store }, job) {
    const head = chain.currentSessionId
    if (typeof head !== 'string' || head === job.owner) return
    let tail = ''
    try {
      const total = Number(job.output?.total ?? 0)
      const from = Math.max(Number(job.output?.earliest ?? 0), total - 4000)
      const read = this.ctx.get('jobs')?.readAt?.(job.id, from, job.owner)
      tail = (read?.chunks ?? []).map(chunk => chunk.text).join('').slice(-2000)
    } catch (error) {
      tail = `(its output could not be read: ${error instanceof Error ? error.message : String(error)})`
    }
    const label = typeof job.label === 'string' && job.label.length > 0 ? job.label.slice(0, 300) : 'background job'
    const how = [job.status, job.exitCode === undefined ? undefined : `exit code ${job.exitCode}`, job.detail].filter(part => typeof part === 'string' ? part.length > 0 : part !== undefined).join(', ')
    const text = ['<relay_job_settled>', `Background job ${job.id} (${label}), left running by the previous head ${job.owner}, ended: ${how}.`, tail.length > 0 ? `The end of its output:\n${tail}` : 'It wrote no output.', '</relay_job_settled>'].join('\n')
    // After the job event: DSH's own notice to the owner goes out within it, and a delivery may not run inside it.
    setImmediate(() => {
      try {
        this.notifySession(head, text)
        const retired = this.ctx.get('agents')?.get?.(job.owner)
        if (retired !== undefined && (retired.status !== 'idle' || (retired.inbox?.nextTurn?.length ?? 0) > 0 || (retired.inbox?.nextStep?.length ?? 0) > 0)) this.cancelAgent(retired, 'relay: the job of a retired head ended; its successor was told')
        this.record(store, chain.chainId, { kind: 'handoff.job-settled', actor: 'system', detail: { jobId: job.id, owner: job.owner, to: head, status: job.status } })
      } catch (error) {
        this.warn(`could not tell ${head} that job ${job.id} of ${job.owner} ended: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  },

  /** Snapshot every chain this Host knows about. */
  status() {
    const signature = this.statusSignature()
    if (this.statusCache !== null && this.statusCache.signature === signature
      && Date.now() - this.statusCache.at < 1000) {
      return this.statusCache.items
    }
    // The index is the authority for which chains exist; the stores are only
    // the ones this lifetime has touched.
    const indexed = this.ensureStores()
    const seen = new Set()
    const items = []
    let incomplete = indexed === undefined
    const peers = new Map()
    for (const [truthDir, store] of this.stores) {
      let chainIds = []
      try {
        chainIds = store.listChainIds()
      } catch (error) {
        incomplete = true
        this.warn(`cannot list chains in ${truthDir}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      for (const chainId of chainIds) {
        if (seen.has(chainId)) continue
        seen.add(chainId)
        try {
          const raw = readAgainOnce(() => store.readChain(chainId))
          if (raw === undefined) continue
          const chain = this.normalizeLocation(raw, store)
          const tamper = this.guard.tamperOf(chainId)
          const document = readAgainOnce(() => store.readFeatures(chainId))
          const progress = document === undefined ? undefined : featureProgress(document)
          const reviewEvidence = Object.fromEntries((document?.features ?? []).map(feature => [feature.id, this.reviewEvidenceOf(chain, feature)]).filter(([, evidence]) => evidence !== undefined))
          const pendingVerifyProposals = this.verifyProposalsOf(chain, document)
          // One read of the chain's commands and waits for the whole entry (each reads and hashes the verify scripts).
          let listed
          const commands = () => (listed ??= this.commandsOf(chainId, document))
          const waitingOn = this.humanWaits(chain, document, commands)
          items.push({
            ...chainSummary(chain, {
              queue: this.queueView(chain, document),
              progress,
              stall: this.stallOf(chain, document, waitingOn),
              waitingOn,
              // How many merge cards the inbox will hold for this chain (a chain can finish several groups at once).
              mergesPending: this.mergeGroupsPending(chain, document).length,
              conflicts: this.crossChainConflicts(chain, document, peers),
              jobs: this.jobsOf(chain),
              tamper,
              estimatedCnyNano: this.estimatedCostNanoCny(chain),
              finishedAt: this.finishedAtOf(chain, store),
              estimateFinishAt: this.liveEstimateFinishAt(chain, store, document),
            }),
            ...this.capabilitiesOf(chain, { tamper, document }),
            // The panel offers the manual follow-up button on a finished chain only while the feature is on.
            aftercareReady: this.aftercare !== null,
            // CR13: the handoff has no session place yet, and why.
            ...(this.handoffWaiting(chain) === undefined ? {} : { handoffWaiting: this.handoffWaiting(chain) }),
            // GitHub #82 C5: the launched groups, where each works and how it stands, for relay_status.
            groups: groupsOf(chain.launchPlan, document, chain.delegationQueue),
            // codex-relay #8: the passing features not checked on the workspace's current code; null while not known.
            featuresStale: this.staleView(chain, document),
            // Verify commands waiting for a human's approval, for the attention list. A chain that is
            // done, under review, or waiting for acceptance has no approval left to take.
            commandsPending: this.config.pluginVerify && this.config.requireCommandApproval && document !== undefined
              && (chain.status === 'planning' || chain.status === 'active' || chain.status === 'paused' || chain.status === 'initializing')
              ? commands().commands.filter(entry => !entry.approved && !entry.deferred).length
              : 0,
            // Review of 1.15.0 (L07): verify scripts another program holds (EBUSY): the chain stays listed and says so.
            scriptsUnreadable: this.config.pluginVerify && this.config.requireCommandApproval && document !== undefined
              ? commands().commands.flatMap(entry => (entry.unreadable ?? []).map(reason => ({ command: entry.command, reason })))
              : [],
            // K33: verify commands a session proposed for features that have one, waiting for the human.
            verifyProposalsPending: pendingVerifyProposals.length,
            // GitHub #51: sources a session proposed to take off a feature, waiting for the human.
            sourceReleasesPending: this.sourceReleasesOf(chain).length,
            ...(Object.keys(reviewEvidence).length > 0 ? { reviewEvidence } : {}),
            reviewDisputesPending: Object.keys(chain.reviewDisputes ?? {}).length,
            // GitHub #98: rulings sessions made on their own, waiting for a human's look (none stops for them).
            ...(() => {
              const waiting = Object.values(chain.rulings ?? {}).filter(ruling => ruling.status === 'pending')
              return { rulingsPending: waiting.length, rulingsPendingUserVisible: waiting.filter(ruling => ruling.userVisible === true).length }
            })(),
            // GitHub #62: the workspace's .relay/defaults.json, while it waits for the human.
            projectDefaultsPending: chain.projectDefaults?.status === 'pending' ? { file: chain.projectDefaults.file, defaults: chain.projectDefaults.defaults } : null,
            noBaselinePending: chain.noBaseline?.status === 'pending' ? { documents: chain.noBaseline.documents } : null,
            originGapsPending: chain.originGaps?.status === 'pending' ? { items: chain.originGaps.items, more: chain.originGaps.more ?? 0 } : null,
            // SB9: the source baseline, its counts, and what a human still has to confirm.
            sourcesView: chain.sources == null ? null : this.sourcesView(chain, store, document),
            // GitHub #27: where the mapping review before coding stands.
            mappingReview: this.mappingReviewView(chain.mappingReview, chainId) ?? null,
            // GitHub #43: an independent review that could not run, until a reviewer answers again.
            reviewFault: this.liveReviewFault(chain),
            // DSH #8 Q1: the model chosen for reviews could not be used; they run on the head's meanwhile.
            reviewModelFault: this.liveReviewModelFault(chain),
            // Writes that failed and were only logged (a full disk), until a human dismisses them.
            writeFault: this.writeFaults.get(chainId) ?? null,
            // H14: the head's ask_user_question calls still waiting for an answer.
            questionsPending: headQuestionsOf(this, chainId),
            // GitHub #48: the branch and how many of its commits are not pushed, by git's last answer.
            push: this.pushStates?.of(chain.cwd) ?? null,
            // DSH supplies token usage only; the nano-CNY figure is our estimate from configured prices.
            tokens: chain.tokens ?? 0,
            // A finish owns the chain until its commands settle; the panel disables the actions
            // the engine would refuse anyway.
            finishing: this.finishingChains.has(chainId),
            // GitHub #17: how far the final run has got ({ done, total, command }), while it runs.
            finishProgress: this.finishProgress.get(chainId) ?? null,
            // K37: what holds the chain now (a merge, a cleanup, a handoff), or null.
            busy: this.busyChains.labelOf(chainId),
            busyMinutes: this.busyChains.heldMinutes(chainId),
            // #127: how far the check after a merge is, or what it waits for; null without one.
            mergeCheck: this.mergeCheckView(chain),
            // K32: a worker's open features tell "done" from "stopped" in relay_status.
            sessionsDetail: chain.sessions.map(session => ({
              ...this.sessionSnapshot(session),
              openFeatures: (document?.features ?? []).filter(feature => feature.assignedSessionId === session.sessionId && !feature.passes).map(feature => feature.id),
              estimatedCnyNano: this.sessionEstimatedCostNanoCny(chain, session.sessionId) || null,
              blockerGuidance: isProposalGuidanceBlocker(session, pendingVerifyProposals),
            })),
            head: this.headState(chain),
          })
        } catch (error) {
          incomplete = true
          this.warn(`cannot read chain ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    // GitHub #44: a finished chain whose directory was removed (its worktree deleted) stays listed, read-only, from its
    // seal, saying its truth directory is gone; it does not drop out of relay_status without a word. GitHub #45: so does
    // one not finished, whose sessions it still holds until a person deletes it.
    for (const entry of indexed ?? []) {
      if (seen.has(entry.chainId) || existsSync(join(entry.truthDir, entry.chainId))) continue
      const seal = this.seals.get(entry.chainId)
      if (seal?.trashed === true) continue
      let chain
      try { chain = JSON.parse(seal?.relay ?? 'null') } catch { chain = null }
      if (typeof chain?.status !== 'string' || !Array.isArray(chain.sessions)) continue
      seen.add(entry.chainId)
      // The workspace truth directory was archived or removed, but the seal still carries
      // the last sealed features document; keep the finished chain's feature statistics.
      let progress
      try {
        const sealedDocument = typeof seal?.features === 'string' ? JSON.parse(seal.features) : seal?.features
        if (sealedDocument !== null && typeof sealedDocument === 'object' && Array.isArray(sealedDocument.features)) {
          progress = featureProgress(sealedDocument)
        }
      } catch {
        /* an unreadable sealed snapshot leaves the counts at 0, as before */
      }
      items.push({ ...chainSummary(chain, { progress }), ...this.capabilitiesOf(chain, { truthMissing: true }), truthDir: entry.truthDir, truthMissing: true })
    }
    items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    // A list missing a chain it could not read is not kept: the next read tries that chain again (L31).
    this.statusCache = incomplete ? null : { signature, at: Date.now(), items }
    return items
  },

  /**
   * Keep a chain record consistent with where it was actually found.
   * A moved or renamed workspace leaves stale absolute paths in relay.json;
   * the store that found the chain wins.
   * @param {object} chain - chain record as read from its own file.
   * @param {import('./chain-store.js').ChainStore} store - the store holding it.
   * @returns {object} the normalized record.
   */
  normalizeLocation(chain, store) {
    const actualTruthDir = store.truthDir
    const actualCwd = typeof store.cwd === 'string' ? store.cwd : dirname(actualTruthDir)
    if (chain.truthDir === actualTruthDir && chain.cwd === actualCwd) return chain
    let updated
    try {
      updated = store.update(chain.chainId, record => {
        record.truthDir = actualTruthDir
        record.cwd = actualCwd
      })
    } catch (error) {
      this.warn(`cannot normalize the location of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
      return chain
    }
    try {
      this.chainIndex.remember(updated)
    } catch (error) {
      this.warn(`cannot refresh the index entry of ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return updated
  },

  /**
   * Raise a chain's handoff cap after it ran out.
   * @param {{ chainId: string, maxHandoffs: number }} input - the new cap.
   * @returns {object} the new status.
   */
  raiseHandoffLimit({ chainId, maxHandoffs }) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'chainId is required')
    }
    if (!Number.isInteger(maxHandoffs) || maxHandoffs < 1 || maxHandoffs > 1000) {
      throw new RelayError(RELAY_CODES.invalid, 'maxHandoffs must be an integer from 1 to 1000')
    }
    const { chain, store } = this.findChain(chainId)
    if (maxHandoffs <= chain.handoffCount) {
      throw new RelayError(RELAY_CODES.invalid, `maxHandoffs must exceed the ${chain.handoffCount} handoffs already used`)
    }
    store.update(chain.chainId, record => {
      record.maxHandoffs = maxHandoffs
      if (record.pausedBy === 'handoff-limit') {
        record.status = 'active'
        record.pausedBy = null
        record.lastError = null
      }
    })
    // GitHub #82 E-F4: only the limit's own blocker goes; another one (deploy X) waits for what it asks.
    if (chain.blocker?.kind === 'external' && String(chain.blocker.action ?? '').startsWith(HANDOFF_LIMIT_ACTION)) {
      this.recordBlocker(store, chain.chainId, null)
      // M40: the wait the limit's blocker.set started ends here (scripts/relay-metrics.mjs humanWaits matches the action).
      this.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'host', detail: { kind: chain.blocker.kind, action: chain.blocker.action, why: 'limit-raised' } })
    }
    this.record(store, chain.chainId, { kind: 'handoff.limit-raised', actor: 'host', detail: { maxHandoffs } })
    this.syncWorkerGoals(chain, store)
    // And the handoff the limit held runs now, not when the head next reports idle.
    if (store.readChain(chain.chainId)?.status === 'active') this.restartSupervision(chain.chainId, store)
    return { chainId: chain.chainId, maxHandoffs, status: store.readChain(chain.chainId)?.status ?? chain.status }
  },

  /** Find one chain among the stores this Host has touched, then the index. */
  findChain(chainId) {
    if (!isChainId(chainId)) {
      throw new RelayError(RELAY_CODES.invalid, 'chainId must look like chain-<uuid>')
    }
    for (const [, store] of this.stores) {
      let chain
      try {
        chain = store.readChain(chainId)
      } catch {
        continue
      }
      if (chain !== undefined) return { chain: this.normalizeLocation(chain, store), store }
    }
    const truthDir = this.chainIndex.locate(chainId)
    if (truthDir !== undefined) {
      const store = this.storeFor(truthDir)
      const chain = store.readChain(chainId)
      if (chain !== undefined) {
        this.stores.set(truthDir, store)
        return { chain: this.normalizeLocation(chain, store), store }
      }
    }
    throw new RelayError(RELAY_CODES.notFound, `chain ${chainId} is not known to this Host`)
  },

  /**
   * @private Whether a feature's review is in line or running: its coverage is not asked about until the verdict.
   * GitHub #78: its reviewer's session on the record counts too: across a relayd restart, before the review is
   * taken up again, the in-memory queue is empty while the review still runs.
   */
  isUnderReview(chain, featureId) {
    return this.featureReviewPending.has(`${chain.chainId}\n${featureId}`)
      || chain.sessions.some(session => session.featureReview === featureId && (session.retiredAt === null || session.retiredAt === undefined))
  },

  /** @private The finish estimate of a chain; null when its audit cannot be read. */
  estimateOf(chainId, store, document, chain = undefined) {
    try {
      const record = chain ?? store.readChain(chainId)
      return estimateChain({ features: document?.features ?? [], audit: this.auditTailOf(chainId, store), now: Date.now(), plan: record?.launchPlan, queue: record?.delegationQueue })
    } catch (error) {
      this.warn(`could not estimate chain ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  },

  /**
   * @private The finish estimate a chain summary shows: only while the chain is working, so a paused,
   * planned, awaiting-acceptance or finished chain carries none.
   */
  liveEstimateFinishAt(chain, store, document, estimate = undefined) {
    if (!['active', 'initializing', 'reviewing'].includes(chain.status)) return null
    const view = estimate === undefined ? this.estimateOf(chain.chainId, store, document, chain) : estimate
    return view?.finishAt ?? null
  },

  /**
   * @private M47: the audit tail the estimate reads, read again only when a log changed (size and time of the host
   * copy and of the workspace log); a panel polling a chain whose audit did not grow reads no audit at all.
   */
  auditTailOf(chainId, store) {
    const stampOf = (path) => {
      try {
        const info = statSync(path)
        return `${info.size}:${info.mtimeMs}`
      } catch {
        return '-'
      }
    }
    const hosted = typeof this.seals?.auditDir === 'string' ? stampOf(join(this.seals.auditDir, `${chainId}.jsonl`)) : '-'
    const stamp = `${hosted}|${stampOf(store.paths(chainId).audit)}`
    this.auditTails ??= new Map()
    const kept = this.auditTails.get(chainId)
    if (kept !== undefined && kept.stamp === stamp) return kept.records
    const records = store.readAudit(chainId, 2000)
    this.auditTails.set(chainId, { stamp, records })
    return records
  },

  /**
   * When a done chain ended: its recorded finishedAt, or for a chain from before that field the time of its
   * `chain.finished` audit record. Reading the audit only happens for those older chains, once for each, and DSH #6 L17:
   * a few at a time: the first list of a home with many of them read every log before it answered. One not looked up yet
   * shows its last update.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {string|null} ISO instant, or null.
   */
  finishedAtOf(chain, store) {
    if (typeof chain.finishedAt === 'string' && chain.finishedAt.length > 0) return chain.finishedAt
    if (chain.status !== 'done') return null
    const updated = typeof chain.updatedAt === 'string' ? chain.updatedAt : null
    this.finishTimes ??= { known: new Map(), reads: 0 }
    const { known } = this.finishTimes
    if (!known.has(chain.chainId)) {
      if (this.finishTimes.reads >= FINISH_TIME_READS) return updated
      if (this.finishTimes.reads === 0) setTimeout(() => { this.finishTimes.reads = 0; this.statusCache = null }, 0).unref?.()
      this.finishTimes.reads += 1
      try {
        known.set(chain.chainId, store.readAudit(chain.chainId, 2000).findLast(entry => entry?.kind === 'chain.finished' && typeof entry.at === 'string')?.at ?? null)
      } catch { /* the last update below, and another look later */ }
    }
    return known.get(chain.chainId) ?? updated
  },

  /**
   * Full view of one chain for the panel and the status tool.
   * @param {string} chainId - chain identity.
   * @returns {object} detail.
   */
  detail(chainId) {
    const { chain, store } = this.findChain(chainId)
    const document = store.readFeatures(chainId)
    const listed = this.commandsOf(chainId, document)
    const textOnlyIds = new Set()
    if (this.config.pluginVerify && document !== undefined) {
      for (const feature of document.features ?? []) {
        const command = resolveVerify(feature, document)
        if (command.length === 0) continue
        try {
          if (textOnlyVerify(command, verifyScripts(command, this.verifyCwdOf(chain, feature.id)))) textOnlyIds.add(feature.id)
        } catch { /* a hint only */ }
      }
    }
    const waitingOn = this.humanWaits(chain, document, () => listed)
    const pendingVerifyProposals = this.verifyProposalsOf(chain, document)
    const missingCompletion = (document?.features ?? []).some(feature => feature.passes === true && typeof feature.completedAt !== 'string')
    const passedAt = new Map()
    if (missingCompletion) {
      try {
        for (const record of this.auditTailOf(chainId, store)) {
          if (record?.kind === 'feature.passed' && typeof record.detail?.id === 'string' && typeof record.at === 'string') passedAt.set(record.detail.id, record.at)
        }
      } catch { /* older chains without an audit keep no completedAt */ }
    }
    // One baseline read feeds both the plan view and the confirmation view.
    const sourceReport = chain.sources == null ? undefined : this.refreshSources(chain, store, document, { write: false })
    const tamper = this.guard.tamperOf(chainId)
    const estimate = this.estimateOf(chainId, store, document, chain)
    return {
      chain: {
        ...chainSummary(chain, {
              queue: this.queueView(chain, document),
        progress: document === undefined ? undefined : featureProgress(document),
        stall: this.stallOf(chain, document, waitingOn),
        waitingOn,
        conflicts: this.crossChainConflicts(chain, document),
        jobs: this.jobsOf(chain),
        tamper,
        estimatedCnyNano: this.estimatedCostNanoCny(chain),
        finishedAt: this.finishedAtOf(chain, store),
        estimateFinishAt: this.liveEstimateFinishAt(chain, store, document, estimate),
        }),
        ...this.capabilitiesOf(chain, { tamper, document }),
        ...(this.handoffWaiting(chain) === undefined ? {} : { handoffWaiting: this.handoffWaiting(chain) }),
      },
      // Sealed and on-disk text of each changed file, for the human's decision.
      // M44: with the version of each on disk, which adopting sends back (relay/resolveTamper seen).
      tamperDetail: (() => {
        const detail = this.guard.tamperDetail(chainId, store)
        return detail === null ? null : { ...detail, files: detail.files.map(file => ({ ...file, diskSha256: diskSeen(file.disk) })) }
      })(),
      // What the plugin will run to verify each feature, and whether a human approved it.
      ...(() => {
        const { commands, missing } = listed
        return {
          commands: this.config.pluginVerify ? commands.map(entry => ({ ...entry, ref: commandRef(chainId, entry) })) : [],
          missingVerify: this.config.pluginVerify ? missing : [],
        }
      })(),
      verifyProposals: pendingVerifyProposals,
      sourceReleases: this.sourceReleasesOf(chain),
      reviewDisputes: Object.entries(chain.reviewDisputes ?? {}).map(([featureId, dispute]) => ({ featureId, ...dispute })),
      // Writes that failed and were only logged (a full disk), until a human dismisses them.
      writeFault: this.writeFaults.get(chainId) ?? null,
      // GitHub #98: every ruling, decided or not.
      // M44: each with the version the pane sends back when deciding it (relay/decideRulings seen).
      rulings: this.rulingsOf(chain).map(ruling => ({ ...ruling, seen: rulingSeen(ruling) })),
      // #120 1.2: every reported problem, open or decided.
      problems: this.problemsOf(chain),
      // claude-longtask-relay #128 2: files of the delivery its last finish left uncommitted, and why.
      uncommittedDelivery: chain.uncommittedDelivery ?? null,
      // #121 M3: what came out after the acceptance.
      defects: Object.entries(chain.defects ?? {}).map(([id, defect]) => ({ id, ...defect })),
      // DSH #8 Q2: what the walk through the delivery found, and what a person made of it.
      walk: chain.walk ?? null,
      // DSH #9 Q5: what the retrospective concluded, and its lessons.
      retro: this.retroView(chain),
      verifyFull: String(document?.verifyFull ?? ''),
      // GitHub #49: the panel edits these too.
      verifyFast: String(document?.verifyFast ?? ''),
      statusCheck: String(document?.statusCheck ?? ''),
      remoteGate: String(document?.remoteGate ?? ''),
      ciGaps: chain.ciGaps ?? null,
      // GitHub #112: commands of the last finish that failed once and passed when run again alone.
      finishFlaky: chain.finishFlaky ?? null,
      // S2-5: the set across chains, item by item, for the plan view.
      sourcesPlan: chain.sources == null ? null : this.planView(chain, store, document, sourceReport),
      verifyFullWaiver: chain.verifyFullWaiver ?? null,
      continuity: chain.continuity ?? null,
      evidenceGaps: evidenceGaps(document?.features ?? []),
      noBaselinePending: chain.noBaseline?.status === 'pending' ? { documents: chain.noBaseline.documents } : null,
      originGapsPending: chain.originGaps?.status === 'pending' ? { items: chain.originGaps.items, more: chain.originGaps.more ?? 0 } : null,
      standingRulings: chain.standingRulings ?? null,
      features: (document?.features ?? []).map(feature => ({
        id: feature.id,
        title: feature.title,
        priority: feature.priority,
        passes: feature.passes,
        evidence: feature.evidence,
        verify: feature.verify,
        notes: feature.notes,
        // Exposed for the panel only; both fields already live on the record.
        coverage: feature.coverage ?? null,
        // OPT5/OPT6: why the plugin recorded smoke for it, and the run that found a verify already green.
        coverageCap: chain.coverageCaps?.[feature.id] ?? null,
        // GitHub #106: its verify only reads file text, so it proves what the file says, not that it works.
        verifyTextOnly: textOnlyIds.has(feature.id),
        greenBeforeWork: chain.greenBeforeWork?.[feature.id] ?? null,
        // #120 2.4: review send-backs, failed verify runs in a row, replans, and whether it waits for a replan or the human.
        attempts: chain.attempts?.[feature.id] === undefined ? null : (({ reviews, verifies, replans, sentBack, hold }) => ({ reviews, verifies, replans, sentBack: sentBack ?? reviews, hold: hold ?? null }))(this.attemptsOf(chain, feature.id)),
        reviewPending: this.isUnderReview(chain, feature.id),
        reviewEvidence: this.reviewEvidenceOf(chain, feature),
        acceptance: feature.acceptance ?? [],
        acceptedBy: feature.acceptedBy ?? null,
        acceptedAt: feature.acceptedAt ?? null,
        completedAt: feature.passes === true ? (feature.completedAt ?? passedAt.get(feature.id) ?? null) : null,
        rest: feature.rest ?? null,
        assignedSessionId: feature.assignedSessionId ?? null,
        // Cluster planning scope; empty when the planning session wrote none.
        files: feature.files ?? [],
        dependsOn: feature.dependsOn ?? [],
        // The plugin's own run of the verify command.
        verification: feature.verification ?? null,
      })),
      mode: chain.mode ?? 'relay',
      launchPlan: chain.launchPlan ?? null,
      // EFF2: the MCP servers its head chose for its workers, null when it left that to the setting.
      workerMcp: chain.workerMcp ?? null,
      earlyConflicts: (chain.earlyConflicts ?? []).map(({ told, ...item }) => item),
      // UI9: when the open features and the chain are expected to finish (`lib/estimate.js`).
      estimate,
      maxClusterSessions: this.config.maxClusterSessions,
      // DSH panel: the status() projection carries these on each row; the
      // selected chain's detail repeats them so its cards need one read.
      projectDefaultsPending: chain.projectDefaults?.status === 'pending' ? { file: chain.projectDefaults.file, defaults: chain.projectDefaults.defaults } : null,
      sourcesView: chain.sources == null ? null : this.sourcesView(chain, store, document, sourceReport),
      mappingReview: this.mappingReviewView(chain.mappingReview, chainId) ?? null,
      handoff: store.readHandoff(chainId).slice(0, 8000),
      truthDir: join(store.truthDir, chainId),
      // Whether the current session wrote the brief a successor would receive.
      handoffFreshness: this.handoffFreshness(chain, store, chain.sessions.find(session => session.sessionId === chain.currentSessionId)),
      sessions: [
        ...chain.sessions.map(session => ({
          ...this.sessionSnapshot(session),
          goal: this.goalViewOf(this.ctx.get('agents')?.get(session.sessionId)),
          blockerGuidance: isProposalGuidanceBlocker(session, pendingVerifyProposals),
        })),
        // L01: the follow-up sessions after the finish (one per tier) are listed (and opened) with the chain's own.
        ...Object.entries(AFTERCARE_FIELDS).flatMap(([level, field]) => {
          const record = chain[field]
          if (typeof record?.sessionId !== 'string') return []
          return [{
            ...this.sessionSnapshot({
              sessionId: record.sessionId,
              role: 'aftercare',
              index: chain.sessions.length,
              joinedAt: record.startedAt ?? null,
              retiredAt: record.outcome === 'running' ? null : (record.endedAt ?? record.overdueAt ?? null),
              retireReason: record.outcome === 'running' ? null : `aftercare-${record.outcome}`,
            }),
            aftercareLevel: level,
            goal: null,
            blockerGuidance: false,
          }]
        }),
      ],
      head: this.headState(chain),
    }
  },

  /**
   * One session's goal, trimmed for the session tabs.
   * @param {object|undefined} agent - live agent, or undefined when unloaded.
   * @returns {object|null} goal summary, or null when the session has none.
   */
  goalViewOf(agent) {
    if (agent === undefined) return null
    try {
      const view = this.ctx.get('goals')?.get?.(agent)
      if (view === undefined) return null
      return {
        phase: view.phase,
        activation: view.activation,
        roundsStarted: view.roundsStarted,
        maxGoalRounds: view.maxGoalRounds,
        blockedCode: view.blockedReason?.code ?? null,
        blockedMessage: view.blockedReason?.message ?? null,
      }
    } catch {
      return null
    }
  },

  /**
   * One session's place in its chain, for the session-scoped tabs.
   * @param {string} sessionId - session to describe.
   * @returns {object|undefined} view, or undefined when the session is not in a chain.
   */
  sessionView(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'sessionId is required')
    }
    let membership
    // A loaded session rediscovers its chain from its own working directory.
    // Right after a plugin reload or Host restart the in-memory stores are
    // empty, and the panel that fills them may never have been opened.
    const agent = this.ctx.get('agents')?.get(sessionId)
    if (agent !== undefined) {
      const located = this.locate(agent.session)
      const self = located?.chain.sessions.find(session => session.sessionId === sessionId)
      if (located !== undefined && self !== undefined) membership = { chain: located.chain, store: located.store, self }
    }
    if (membership === undefined) {
      let fallback
      for (const [, store] of this.stores) {
        for (const chainId of store.listChainIds()) {
          let chain
          try {
            chain = store.readChain(chainId)
          } catch {
            continue
          }
          if (chain === undefined) continue
          const self = chain.sessions.find(session => session.sessionId === sessionId)
          if (self === undefined) continue
          // A chain that retired this session or is finished gives way to one it still works on.
          if ((self.retiredAt !== null && self.retiredAt !== undefined) || chain.status === 'done') {
            if (fallback === undefined || (fallback.chain.status === 'done' && chain.status !== 'done')) fallback = { chain, store, self }
            continue
          }
          membership = { chain, store, self }
          break
        }
        if (membership !== undefined) break
      }
      membership ??= fallback
    }
    if (membership === undefined) {
      const deleted = this.deletedChainForSession(sessionId)
      return deleted === undefined ? undefined : { chain: null, deleted }
    }
    const { chain, store, self } = membership
    const document = store.readFeatures(chain.chainId)
    const features = document?.features ?? []
    const describe = session => ({
      ...this.sessionSnapshot(session),
      goal: this.goalViewOf(this.ctx.get('agents')?.get(session.sessionId)),
      planMode: this.planActive(this.ctx.get('agents')?.get(session.sessionId)),
    })
    const brief = feature => ({
      id: feature.id,
      title: feature.title,
      passes: feature.passes,
      evidence: feature.evidence,
      verify: feature.verify,
      coverage: feature.coverage ?? null,
      acceptedBy: feature.acceptedBy ?? null,
      // The acceptance gate requires a stamp; without it the session tab must not claim the partial coverage was accepted.
      acceptedAt: feature.acceptedAt ?? null,
      completedAt: feature.completedAt ?? null,
      assignedSessionId: feature.assignedSessionId ?? null,
    })
    const children = chain.sessions
      .filter((session) => {
        if (session.parentSessionId === sessionId) return true
        // A cluster head inherits the workers its predecessors launched: they
        // were spawned by an earlier leg, and the current head still verifies
        // and reclaims them.
        return chain.mode === 'cluster' && chain.currentSessionId === sessionId
          && session.parentSessionId !== null && session.parentSessionId !== undefined
      })
      .map(session => {
        const owned = features.filter(feature => feature.assignedSessionId === session.sessionId)
        return {
          ...describe(session),
          features: owned.map(feature => feature.id),
          featuresPassed: owned.filter(feature => feature.passes).length,
          // Titles and pass state, so the tab does not show bare ids.
          featureList: owned.map(feature => ({ id: feature.id, title: feature.title, passes: feature.passes })),
        }
      })
    const mainlineIds = new Set(chain.sessions
      .filter(session => session.parentSessionId === null || session.parentSessionId === undefined)
      .map(session => session.sessionId))
    // A feature a retired mainline leg still owns belongs to the mainline, not to
    // a downstream worker. The old definition (unassigned only) hid it from both
    // tabs once that leg retired.
    const mainlineFeatures = features
      .filter((feature) => {
        const owner = typeof feature.assignedSessionId === 'string' && feature.assignedSessionId.length > 0
          ? feature.assignedSessionId
          : null
        return owner === null || mainlineIds.has(owner)
      })
      .map(brief)
    const waitingOn = this.humanWaits(chain, document)
    return {
      chain: {
        ...chainSummary(chain, {
              queue: this.queueView(chain, document),
        progress: document === undefined ? undefined : featureProgress(document),
        stall: this.stallOf(chain, document, waitingOn),
        waitingOn,
        conflicts: this.crossChainConflicts(chain, document),
        jobs: this.jobsOf(chain),
        estimatedCnyNano: this.estimatedCostNanoCny(chain),
        finishedAt: this.finishedAtOf(chain, store),
        }),
        ...this.capabilitiesOf(chain, { tamper: this.guard.tamperOf(chain.chainId), document }),
      },
      head: this.headState(chain),
      self: describe(self),
      parent: self.parentSessionId === null || self.parentSessionId === undefined
        ? null
        : chain.sessions.find(session => session.sessionId === self.parentSessionId) === undefined
          ? { sessionId: self.parentSessionId }
          : describe(chain.sessions.find(session => session.sessionId === self.parentSessionId)),
      children,
      assignedFeatures: features
        .filter(feature => feature.assignedSessionId === sessionId)
        .map(brief),
      // Features nobody was delegated: the chain's main-line session works on these.
      openFeatures: features
        .filter(feature => typeof feature.assignedSessionId !== 'string' || feature.assignedSessionId.length === 0)
        .map(brief),
      // What the mainline tab shows: open features plus anything a mainline leg
      // (current or retired) owns, so a handing-off head never hides its work.
      // Only a mainline session needs it; a worker reads assignedFeatures.
      mainlineFeatures: self.parentSessionId === null || self.parentSessionId === undefined ? mainlineFeatures : [],
    }
  },

  /**
   * One truth-source document of a chain, for the panel's document reader.
   * Long ledgers return their newest part: the tail is what a reader wants from
   * an append-only file.
   * @param {string} chainId - chain identity.
   * @param {'handoff'|'progress'|'history'|'decisions'|'traps'|'plan'|'spec'} name - which document.
   * @returns {{ name: string, text: string, truncated: boolean }} document text.
   */
  doc(chainId, name) {
    if (!['handoff', 'progress', 'history', 'decisions', 'traps', 'plan', 'spec'].includes(name)) {
      throw new RelayError(RELAY_CODES.invalid, `unknown document ${String(name)}`)
    }
    const { store } = this.findChain(chainId)
    let text = ''
    try {
      text = readFileSync(store.paths(chainId)[name], 'utf8')
    } catch {
      /* a document that was never written reads as empty */
    }
    const limit = 16000
    return { name, text: text.length > limit ? text.slice(-limit) : text, truncated: text.length > limit }
  },

  /**
   * Newest audit records for one chain.
   * @param {string} chainId - chain identity.
   * @param {number} [limit] - newest records to return.
   * @returns {Array<object>} records, oldest first within the returned window.
   */
  audit(chainId, limit) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'chainId is required')
    }
    const { store } = this.findChain(chainId)
    return store.readAudit(chainId, limit)
  },

  /**
   * How many handoffs the history file already records.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {string} chainId - chain identity.
   * @returns {number} entry count.
   */
  historyEntries(store, chainId) {
    try {
      return (store.readHistory(chainId).match(/^## Handoff #/gm) ?? []).length
    } catch {
      return 0
    }
  },

  /**
   * Append the brief the retiring session wrote, so a later session can still
   * read it after HANDOFF.md is overwritten.
   * @param {import('./chain-store.js').ChainStore} store - chain store.
   * @param {object} chain - chain record.
   * @param {{ from: string, to: string, handoffNo: number, reason: string, handoff: string }} entry - handoff facts.
   * @returns {void}
   */
  appendHistory(store, chain, entry) {
    const brief = entry.handoff.trim()
    const body = [
      `## Handoff #${entry.handoffNo} — ${entry.from} → ${entry.to} — ${new Date().toISOString()}`,
      `Reason: ${entry.reason}`,
      '',
      brief.length === 0 ? '(the previous session wrote no handoff brief)' : brief,
    ].join('\n')
    try {
      store.appendHistory(chain.chainId, body)
    } catch (error) {
      this.warn(`could not append the handoff history for ${chain.chainId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /**
   * OPT3: what the chain changed since it started, for a review session that has no shell.
   * @param {{ agent?: object, chainId?: string, path?: string }} input - optional path narrows it to one file or folder.
   * @returns {Promise<{ chainId: string, base: string, path: string|null, truncated: boolean, text: string }>} the diff.
   */
  async diff({ agent, chainId, path }) {
    const { chain, store } = this.resolveChain(agent, chainId)
    if (typeof chain.baseCommit !== 'string' || chain.baseCommit.length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'This chain has no start commit (its workspace was not a git repository when it started); compare the files with SPEC.md and PLAN.md directly.')
    }
    const narrowed = typeof path === 'string' && path.trim().length > 0 ? path.trim() : null
    // OPT11: a feature reviewer of a worktree group's feature sees that group's worktree.
    const callerId = agent?.session?.id ?? agent?.id
    const reviewCwd = chain.sessions.find(session => session.sessionId === callerId)?.reviewCwd
    const { text, truncated } = await diffSince({ cwd: typeof reviewCwd === 'string' ? reviewCwd : (store.cwd ?? chain.cwd), base: chain.baseCommit, path: narrowed ?? undefined })
    return {
      chainId: chain.chainId,
      base: chain.baseCommit,
      path: narrowed,
      truncated,
      ...(truncated ? { hint: `Cut off at ${DIFF_LIMIT} characters; call relay_diff again with path set to one file or folder from the summary (a single file whose diff is longer: read the file itself).` } : {}),
      text,
    }
  },

  /**
   * Search this chain's memory for lines containing every word of the query.
   * The ledgers grow across handoffs, so recall lets a session look things up
   * instead of reading every file in full.
   * @param {{ agent?: object, chainId?: string, query: string, limit?: number }} input - recall input.
   * @returns {{ chainId: string, query: string, total: number, returned: number, truncated: boolean, matches: Array<object> }} matches.
   */
  recall({ agent, chainId, query, limit }) {
    if (typeof query !== 'string' || query.trim().length === 0) {
      throw new RelayError(RELAY_CODES.invalid, 'query is required')
    }
    const { chain, store } = this.resolveChain(agent, chainId)
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 30
    const paths = store.paths(chain.chainId)
    const matches = []
    let total = 0

    /** Match one line at a time; used for JSON where a paragraph has no meaning. */
    const collectLines = (name, file) => {
      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        return
      }
      for (const [index, line] of text.split(/\r?\n/).entries()) {
        if (!words.every(word => line.toLowerCase().includes(word))) continue
        total += 1
        if (matches.length < cap) matches.push({ file: name, line: index + 1, text: line.trim().slice(0, 240) })
      }
    }

    /** Match a blank-line separated block and report the block's first line. */
    const collectParagraphs = (name, file) => {
      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch {
        return
      }
      let start = -1
      let buffer = []
      const flush = () => {
        if (buffer.length === 0) return
        const body = buffer.join('\n')
        if (words.every(word => body.toLowerCase().includes(word))) {
          total += 1
          if (matches.length < cap) {
            matches.push({ file: name, line: start, text: body.trim().replace(/\s+/g, ' ').slice(0, 240) })
          }
        }
        start = -1
        buffer = []
      }
      for (const [index, line] of text.split(/\r?\n/).entries()) {
        if (line.trim().length === 0) {
          flush()
          continue
        }
        if (buffer.length === 0) start = index + 1
        buffer.push(line)
      }
      flush()
    }

    collectParagraphs('PLAN.md', paths.plan)
    collectParagraphs('HANDOFF.md', paths.handoff)
    collectParagraphs('history.md', paths.history)
    collectParagraphs('PROGRESS.md', paths.progress)
    collectParagraphs('decisions.md', paths.decisions)
    collectParagraphs('traps.md', paths.traps)
    collectLines('features.json', paths.features)
    // The audit log can grow without bound; only its tail is searchable.
    try {
      for (const record of store.readAudit(chain.chainId, 500)) {
        const body = JSON.stringify(record)
        if (!words.every(word => body.toLowerCase().includes(word))) continue
        total += 1
        if (matches.length < cap) matches.push({ file: 'audit.jsonl', line: null, text: body.slice(0, 240) })
      }
    } catch {
      /* the audit log is optional */
    }
    return {
      chainId: chain.chainId,
      query: query.trim(),
      total,
      returned: matches.length,
      truncated: total > matches.length,
      matches,
    }
  },
}

/**
 * GitHub #82 C5: the groups a cluster launch opened, as relay_status shows them: each one's features, where it works
 * (a worktree and its branch) and how it stands. Null before a launch.
 * GitHub #85: a group that did not open but whose features other sessions passed or took on reads `taken-over`.
 * @param {object|null|undefined} plan - the chain's launchPlan.
 * @param {{ features: Array<object> }} [document] - the chain's features.
 * @returns {Array<object>|null} the groups.
 */
export function groupsOf(plan, document, queue = []) {
  if (!Array.isArray(plan?.results)) return null
  const byId = new Map((plan.groups ?? []).map(group => [group.id, group]))
  return plan.results.map((result) => {
    const group = byId.get(result.id) ?? {}
    const own = (group.features ?? []).map(id => document?.features?.find(feature => feature.id === id))
    const takenOver = own.length > 0 && own.every(feature => feature !== undefined && (feature.passes === true || (typeof feature.assignedSessionId === 'string' && feature.assignedSessionId !== '')))
    const state = result.waiting === true ? 'waiting' : result.launched !== true ? (takenOver ? 'taken-over' : 'failed') : result.merge?.status === 'merged' ? 'merged' : result.merge?.status === 'conflict' ? 'conflict' : 'open'
    return {
      id: result.id,
      ...(typeof group.title === 'string' ? { title: group.title } : {}),
      features: group.features ?? [],
      state,
      // GitHub #126: how many of its batches still wait in the delegation queue.
      ...(((waiting) => (waiting > 0 ? { batchesWaiting: waiting } : {}))(queue.filter(entry => entry.batch === true && entry.features.some(id => group.features?.includes(id))).length)),
      ...(typeof result.sessionId === 'string' ? { sessionId: result.sessionId } : {}),
      ...(result.waitsForSpace ? { waitsForSpace: true } : {}),
      ...(result.worktree === undefined ? {} : { worktree: result.worktree.path, branch: result.worktree.branch }),
      ...(state === 'failed' || state === 'waiting' || state === 'taken-over' ? { reason: String(result.reason ?? '').slice(0, 200) } : {}),
    }
  })
}
