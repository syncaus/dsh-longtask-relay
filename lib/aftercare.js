/**
 * Event-driven follow-up after a chain is done.
 *
 * A finished chain is queued once; one fresh session at a time receives the
 * configured prompt with the chain facts. Pending and already-triggered chains
 * survive a reload in `<DSH_HOME>/longtask-relay/aftercare/trigger.json`, so a
 * failed create/prompt is retried and a second finished chain waits its turn.
 *
 * L04 (native-20): one follow-up never holds the queue for good. A run still going after AFTERCARE_TIMEOUT_MS lets
 * the next chain start; a chain whose session could not be opened or prompted after AFTERCARE_ATTEMPTS tries is given
 * up; a run a Host restart cut off is told to go on. Each of these is written on the finished chain
 * (`chain.aftercare`) and waits in the to-dos until a person dismisses it.
 *
 * F09: only the relayd holding the aftercare duty (a claim of `engine.claims` named after this aftercare home) owns
 * the shared state: it alone resumes, pumps, reacts to session events and sweeps for done chains that never reached
 * the queue. State is written under a unique temporary name and a candidate state is adopted in memory only after
 * the write succeeded; "delivering" (session, requestId, time) is persisted before a prompt goes out, so a reload,
 * crash or failed save asks the same session to go on, or to start if the task never reached it (DSH #6 L6).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { relayHome } from './home.js'

/** How many handled chain ids are kept for duplicate suppression. */
const TRIGGERED_KEPT = 200
/** Delay before retrying a failed session create or prompt. */
const DEFAULT_RETRY_MS = 60_000
/** F09: how often a relayd without the aftercare duty tries to take it over. */
const DEFAULT_CLAIM_MS = 15_000
/** F09: how often the duty holder looks for done chains that never reached the queue. */
const DEFAULT_SWEEP_MS = 60_000
/** L04: how long one follow-up run may hold the queue before the next finished chain starts anyway. */
export const AFTERCARE_TIMEOUT_MS = 60 * 60_000
/** L04: failed creates or prompts of one chain before its follow-up is given up. */
export const AFTERCARE_ATTEMPTS = 3
/** Outcomes a person is told about (a to-do until dismissed). */
const AFTERCARE_FAULTS = new Set(['timeout', 'failed', 'interrupted'])
/** P28: timed-out follow-up sessions kept so they are still archived when they end. */
const OVERDUE_KEPT = 50

/**
 * The to-do text for a follow-up that went wrong, or null when there is nothing to tell.
 * @param {object|null|undefined} aftercare - the finished chain's `aftercare` record.
 * @returns {string|null}
 */
export function aftercareFaultText(aftercare) {
  if (aftercare == null || !AFTERCARE_FAULTS.has(aftercare.outcome) || aftercare.dismissedAt != null) return null
  const session = typeof aftercare.sessionId === 'string' ? `跟进会话 ${aftercare.sessionId.slice(0, 16)}` : '跟进会话'
  if (aftercare.outcome === 'timeout') return `链结束后的${session}跑了 ${Math.round((aftercare.timeoutMs ?? AFTERCARE_TIMEOUT_MS) / 60_000)} 分钟还没结束，已不再占着跟进队列，后面结束的链照常跟进；去会话里看看它是不是卡在审批或提问上`
  if (aftercare.outcome === 'failed') return `链结束后的${session}没能开始（试了 ${aftercare.attempts ?? AFTERCARE_ATTEMPTS} 次）：${aftercare.reason ?? ''}；这条链不再自动跟进，要跟进请自己开会话`
  return `宿主重启打断了链结束后的${session}，让它接着做的提示没送到：${aftercare.reason ?? ''}；去会话里让它接着做`
}

/** The empty durable state. */
function emptyState() {
  return { version: 1, active: null, pending: [], triggered: {}, overdue: [] }
}

/** Only a well-formed state object is loaded; anything else starts empty. */
function stateOf(value) {
  if (value === null || typeof value !== 'object') return emptyState()
  return {
    version: 1,
    active: value.active !== null && typeof value.active === 'object' && typeof value.active?.chainId === 'string' && typeof value.active?.sessionId === 'string' ? value.active : null,
    pending: Array.isArray(value.pending) ? value.pending.filter(entry => entry !== null && typeof entry === 'object' && typeof entry.chainId === 'string') : [],
    triggered: value.triggered !== null && typeof value.triggered === 'object' && !Array.isArray(value.triggered) ? value.triggered : {},
    ...(typeof value.since === 'string' ? { since: value.since } : {}),
    overdue: Array.isArray(value.overdue) ? value.overdue.filter(entry => entry !== null && typeof entry === 'object' && typeof entry.chainId === 'string' && typeof entry.sessionId === 'string') : [],
  }
}

export class AftercareTrigger {
  /**
   * @param {object} engine - the relay engine.
   * @param {{ home?: string, retryMs?: number, claimMs?: number, sweepMs?: number }} [options] - test seams.
   */
  constructor(engine, options = {}) {
    this.engine = engine
    this.home = options.home ?? join(relayHome(), 'aftercare')
    this.stateFile = join(this.home, 'trigger.json')
    this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS
    this.timeoutMs = options.timeoutMs ?? AFTERCARE_TIMEOUT_MS
    // F09: how often a relayd without the duty looks again, and how often the duty holder sweeps for lost triggers.
    this.claimMs = options.claimMs ?? DEFAULT_CLAIM_MS
    this.sweepMs = options.sweepMs ?? DEFAULT_SWEEP_MS
    // The duty is one per aftercare home, so two relayds on the same data never drive the same queue.
    this.duty = `aftercare-${createHash('sha256').update(resolve(this.home)).digest('hex').slice(0, 12)}`
    this.onDuty = false
    this.claimTimer = null
    this.sweepTimer = null
    this.overdue = null
    this.state = emptyState()
    this.unloaded = false
    this.pumping = false
    this.abort = null
    this.releaseAfterPump = false
    this.unplaced = new Set()
    this.sawRunning = false
    this.timer = null
    this.load()
  }

  /** Read the saved state; a missing or corrupt file starts empty with a warning. */
  load() {
    if (!existsSync(this.stateFile)) {
      this.state = emptyState()
      return
    }
    try {
      this.state = stateOf(JSON.parse(readFileSync(this.stateFile, 'utf8')))
    } catch (error) {
      this.state = emptyState()
      this.engine.warn(`could not read aftercare state ${this.stateFile}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * DSH #6 B1: follow-ups were turned off: turned on again they are for the chains done from then on.
   * @param {object} engine - the relay engine.
   * @param {{ home?: string }} [options] - as for the constructor.
   */
  static turnedOff(engine, options = {}) {
    const off = new AftercareTrigger(engine, options)
    // The queue is another relayd's while it holds the duty.
    if (off.state.since === undefined || !engine.claims.claim(off.duty)) return
    off.load()
    const { since: _, ...rest } = off.state
    off.save(rest)
    engine.claims.release(off.duty)
  }

  /** A deep copy of a durable state, so a candidate can be built without touching the adopted one. */
  cloneState() {
    return JSON.parse(JSON.stringify(this.state))
  }

  /**
   * F09: write the state atomically under a unique temporary name; a failed write is a warning, never a throw.
   * @param {object} [state] - the state to write; defaults to the adopted one.
   * @returns {boolean} whether the file was written and renamed into place.
   */
  save(state = this.state) {
    const temp = `${this.stateFile}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(this.home, { recursive: true })
      writeFileSync(temp, `${JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2)}\n`)
      renameSync(temp, this.stateFile)
      return true
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch { /* the temp file may not exist */ }
      this.engine.warn(`could not write aftercare state ${this.stateFile}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** F09: adopt a candidate state only after it was saved; a failed save leaves the in-memory state as it was. */
  commit(next) {
    if (!this.save(next)) return false
    this.state = next
    return true
  }

  /**
   * F09: take or keep the aftercare duty of this home. Only the holder owns the shared state file; another relayd
   * loading the same data waits for it instead of resuming, pumping or overwriting it. Taking over from a former
   * holder (or the first claim) reads the state it left, never a stale copy read at construction.
   * @returns {boolean} whether this relayd holds the duty now.
   */
  ensureDuty() {
    if (this.unloaded) return false
    let held = false
    try {
      held = this.engine.claims.claim(this.duty)
    } catch (error) {
      this.engine.warn(`could not claim the aftercare duty ${this.duty}: ${error instanceof Error ? error.message : String(error)}`)
      held = false
    }
    if (held) {
      if (this.claimTimer !== null) {
        clearTimeout(this.claimTimer)
        this.claimTimer = null
      }
      if (!this.onDuty) {
        this.onDuty = true
        this.load()
        this.firstDuty ??= new Date().toISOString()
        this.noteSince()
        this.scheduleSweep()
      }
      return true
    }
    if (this.onDuty) {
      this.onDuty = false
      this.stopTimers()
    }
    this.scheduleClaim()
    return false
  }

  /** When follow-ups were turned on, written once; one that could not be written is tried again at each sweep. */
  noteSince() {
    if (this.state.since === undefined) this.commit({ ...this.cloneState(), since: this.firstDuty })
  }

  /** F09: whether this relayd still holds the duty; losing it stops every timer and touches no shared state. */
  held() {
    if (this.unloaded || !this.onDuty) return false
    return this.ownsDuty()
  }

  /** Whether the duty file still names this instance, even while unloading (used to settle an in-flight start under the claim). */
  ownsDuty() {
    let held = false
    try { held = this.engine.claims.holds(this.duty) } catch { held = false }
    if (held) return true
    this.onDuty = false
    this.stopTimers()
    this.scheduleClaim()
    return false
  }

  releaseDutyNow() {
    if (this.onDuty) {
      try { this.engine.claims.release(this.duty) } catch { /* already gone or unreachable */ }
      this.onDuty = false
    }
  }

  /** Stop the retry, timeout and sweep timers (losing the duty or unloading). */
  stopTimers() {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.stopOverdue()
    if (this.sweepTimer !== null) clearTimeout(this.sweepTimer)
    this.sweepTimer = null
  }

  /** F09: a relayd without the duty looks again later for its turn (unref'd: it never keeps the host alive). */
  scheduleClaim() {
    if (this.unloaded || this.onDuty || this.claimTimer !== null) return
    this.claimTimer = setTimeout(() => {
      this.claimTimer = null
      if (this.unloaded) return
      void this.resume().catch(error => this.engine.warn(`could not resume aftercare triggers: ${error instanceof Error ? error.message : String(error)}`))
    }, this.claimMs)
    this.claimTimer.unref?.()
  }

  /** F09: the duty holder's periodic compensation sweep for done chains that never reached the queue. */
  scheduleSweep() {
    if (this.unloaded || !this.onDuty || this.sweepTimer !== null) return
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null
      if (!this.held()) return
      try {
        this.sweep()
      } catch (error) {
        this.engine.warn(`could not sweep finished chains for aftercare: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.scheduleSweep()
    }, this.sweepMs)
    this.sweepTimer.unref?.()
  }

  /**
   * F09: enqueue the done chains that are neither queued, active, overdue nor triggered, and carry no aftercare record
   * yet: a chain whose completion could not queue it (a crash between the done write and enqueue, a failed save) or
   * one another relayd finished while this one holds the duty. Runs at start (resume) and periodically while on duty.
   * DSH #6 B1: only the ones done since follow-ups were turned on: the first start queued every chain ever finished, a
   * paid session each.
   * @returns {number} how many chains were queued.
   */
  sweep() {
    if (this.unloaded || !this.held()) return 0
    this.noteSince()
    let entries = []
    try {
      entries = this.engine.chainIndex?.entries?.() ?? []
    } catch {
      return 0
    }
    let added = 0
    for (const entry of entries) {
      try {
        if (typeof entry?.chainId !== 'string' || typeof entry?.truthDir !== 'string') continue
        if (!existsSync(entry.truthDir)) continue
        const chainId = entry.chainId
        const state = this.state
        if (state.triggered[chainId] !== undefined || state.active?.chainId === chainId || state.overdue.some(item => item.chainId === chainId) || state.pending.some(item => item.chainId === chainId)) continue
        const store = this.engine.storeFor(entry.truthDir)
        const chain = store.readChain(chainId)
        if (chain?.status !== 'done') continue
        if (!(Date.parse(chain.finishedAt) >= Date.parse(this.state.since))) continue
        // A chain that already carries an aftercare record was handled before (its triggered id may have been pruned).
        if (chain.aftercare != null) continue
        const finished = (store.readAudit?.(chainId, 500) ?? []).filter(record => record?.kind === 'chain.finished').at(-1)
        const evidence = typeof finished?.detail?.evidence === 'string' ? finished.detail.evidence : null
        if (this.enqueue(chain, store, evidence)) added += 1
      } catch (error) {
        this.engine.warn(`could not sweep finished chain ${entry?.chainId ?? '?'} for aftercare: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return added
  }

  /** Read the configured prompt; relative paths live beside the trigger state. */
  readPrompt() {
    const configured = String(this.engine.config.aftercarePromptFile ?? '').trim()
    if (configured.length === 0) throw new Error('aftercarePromptFile is empty')
    const file = isAbsolute(configured) ? configured : resolve(this.home, configured)
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    if (text.trim().length === 0) throw new Error(`aftercare prompt ${file} is empty`)
    return text
  }

  /** The message a fresh session receives: trigger facts, then the prompt. */
  renderPrompt(prompt, entry) {
    const lines = [
      '【任务链结束触发】',
      `- chainId: ${entry.chainId}`,
      `- 结束时间: ${entry.finishedAt}`,
      `- 原任务工作区: ${entry.cwd ?? ''}`,
      `- 原任务真源根目录（.relay）: ${entry.truthDir ?? ''}`,
    ]
    if (typeof entry.evidence === 'string' && entry.evidence.length > 0) lines.push(`- 完成证据: ${entry.evidence}`)
    return `${lines.join('\n')}\n\n${prompt.trim()}\n`
  }

  /**
   * F09: what a session that already exists receives on recovery: it goes on, or says that it is done. DSH #6 L6: the
   * task is told again below, for the delivery that was cut off before it reached the session.
   */
  renderContinue(entry) {
    const text = `【任务链结束触发】宿主重启或上一次投递没有确认完成（chainId: ${entry.chainId}）。如果上面已经有这个跟进任务，请继续做，不要从头再做；已经完成就直接说已经完成了。\n`
    try {
      return `${text}\n如果上面没有，任务内容如下：\n\n${this.renderPrompt(this.readPrompt(), entry)}`
    } catch {
      return text
    }
  }

  /**
   * Queue one finished chain. Called from completeChain; duplicate calls and
   * chains already handled are ignored. F09: only the duty holder writes the queue; another relayd's finished chain
   * is picked up by the holder's sweep (its done record stays on disk).
   * @param {object} chain - done chain record.
   * @param {object} store - its store.
   * @param {string} [evidence] - completion evidence.
   * @returns {boolean} whether it was added to the queue.
   */
  enqueue(chain, store, evidence) {
    if (this.unloaded) return false
    const chainId = chain?.chainId
    if (typeof chainId !== 'string' || chainId.length === 0) return false
    if (!this.ensureDuty()) return false
    const state = this.state
    if (state.triggered[chainId] !== undefined) return false
    const pending = state.pending.find(entry => entry.chainId === chainId)
    if (pending !== undefined) {
      // F09: a chain the sweep queued first (its completion audit not written yet, so no evidence on it) is enriched
      // by the explicit enqueue that follows; an entry that already carries evidence is left as it is.
      if ((pending.evidence === null || pending.evidence === undefined) && typeof evidence === 'string' && evidence.length > 0) {
        const enriched = this.cloneState()
        const item = enriched.pending.find(entry => entry.chainId === chainId)
        if (item === undefined) return false
        item.evidence = evidence
        if (!this.commit(enriched)) return false
        void this.pump()
      }
      return false
    }
    if (state.active?.chainId === chainId || state.overdue.some(entry => entry.chainId === chainId)) return false
    const now = new Date().toISOString()
    const next = this.cloneState()
    next.pending.push({
      chainId,
      cwd: chain.cwd ?? store?.cwd ?? null,
      truthDir: store?.truthDir ?? null,
      finishedAt: now,
      evidence: typeof evidence === 'string' ? evidence : null,
      enqueuedAt: now,
      attempts: 0,
      lastError: null,
      sessionId: null,
      requestId: null,
      deliveringAt: null,
    })
    // F09: adopted only when written: a failed save keeps the in-memory state (and its triggered history) as it was.
    if (!this.commit(next)) return false
    void this.pump()
    return true
  }

  /** Launch the next pending trigger unless a follow-up session is active. */
  async pump() {
    if (this.unloaded || this.pumping) return
    if (!this.ensureDuty()) return
    if (this.state.active !== null) return
    const first = this.state.pending[0]
    if (first === undefined) return
    const chainId = first.chainId
    this.pumping = true
    const abort = new AbortController()
    this.abort = abort
    let next = false
    try {
      const controller = this.engine.ctx.get('sessionController')
      if (typeof controller?.create !== 'function' || typeof controller?.prompt !== 'function') throw new Error('sessionController is unavailable')
      const prior = typeof first.sessionId === 'string' && first.sessionId.length > 0 ? first.sessionId : null
      // F09: a delivery that was persisted before prompting keeps its requestId and gets the idempotent follow-up.
      // H1: a session that was only created (delivering save failed, unloaded right after create, placement failed)
      // never received the task text, so its retry must still send the full prompt; `prompting !== false` keeps old
      // delivering entries readable.
      const attempted = prior !== null && typeof first.requestId === 'string' && first.requestId.length > 0
        && typeof first.deliveringAt === 'string' && first.prompting !== false
      const storedRequestId = attempted ? first.requestId : null
      const text = attempted ? this.renderContinue(first) : this.renderPrompt(this.readPrompt(), first)
      let sessionId = prior
      let cwd
      const placementCwd = String(this.engine.config.aftercareCwd ?? '').trim() || first.cwd || undefined
      if (sessionId === null) {
        cwd = placementCwd
        const preset = String(this.engine.config.aftercareAgentPreset ?? '').trim()
        const created = await controller.create({ ...(cwd === undefined ? {} : { cwd }), ...(preset.length === 0 ? {} : { agentPreset: preset }) })
        sessionId = created?.sessionId
        if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('sessionController.create returned no sessionId')
        this.unplaced.add(sessionId)
        if (this.unloaded) {
          // F09: unloaded right after the create: record the session without prompting, so a later start asks that
          // session to continue instead of opening another one. Disposal keeps the duty until this in-flight start
          // settles; re-read the latest state under that claim and merge only the created session into it.
          if (this.ownsDuty()) {
            this.load()
            const kept = this.cloneState()
            const item = kept.pending.find(entry => entry.chainId === chainId)
            if (item !== undefined && !(typeof item.sessionId === 'string' && item.sessionId.length > 0)) {
              item.sessionId = sessionId
              item.placementPending = true
              item.prompting = false
              if (!this.commit(kept)) {
                // A: if the created session cannot be recorded, archive it instead of leaving an orphan to be
                // duplicated by the next holder.
                try { await this.engine.archiveSession?.(sessionId) } catch { /* best effort orphan cleanup */ }
              }
            } else {
              try { await this.engine.archiveSession?.(sessionId) } catch { /* best effort orphan cleanup */ }
            }
          } else {
            try { await this.engine.archiveSession?.(sessionId) } catch { /* best effort orphan cleanup */ }
          }
          return
        }
        if (!this.held()) {
          // P47: created but another relayd took the duty before we could record it: close the orphan instead of
          // leaving an unprompted session behind.
          try { await this.engine.archiveSession?.(sessionId) } catch { /* best effort orphan cleanup */ }
          return
        }
      }
      const requestId = attempted ? storedRequestId ?? `relay-aftercare-${chainId}-resume-${randomUUID().slice(0, 8)}` : `relay-aftercare-${chainId}-${randomUUID().slice(0, 8)}`
      const now = new Date().toISOString()
      // F09: persist "delivering" (session, requestId, time) BEFORE the prompt; if this write fails nothing is sent
      // and the in-memory state is not advanced.
      const delivering = this.cloneState()
      const marked = delivering.pending.find(entry => entry.chainId === chainId)
      if (marked === undefined) return
      marked.sessionId = sessionId
      marked.requestId = requestId
      marked.deliveringAt = now
      marked.prompting = false
      marked.placementPending = true
      if (!this.commit(delivering)) {
        // P47: the session was already created; keep it in the in-memory pending entry so the next retry records and
        // prompts this same session instead of creating a second orphan (the disk still has the old state until a save succeeds).
        const remembered = this.state.pending.find(entry => entry.chainId === chainId)
        if (remembered !== undefined) {
          if (!(typeof remembered.sessionId === 'string' && remembered.sessionId.length > 0)) remembered.sessionId = sessionId
          remembered.placementPending = true
          remembered.prompting = false
        }
        this.scheduleRetry()
        return
      }
      // L01: the follow-up sits in the workspace it works in, not under "Ungrouped".
      // P48/A: placementPending is persisted before the prompt, so a crash or a failed placement is retried on the
      // next pump/reload. A failure there must not be treated as placed or as a delivered prompt.
      const needsPlacement = prior === null || first.placementPending === true || this.unplaced.has(sessionId)
        || (!attempted && first.placementPending !== false)
      if (needsPlacement) {
        let placed = false
        try {
          placed = (await this.engine.placeSession?.(sessionId, placementCwd, { homeCwd: first.cwd || placementCwd })) !== false
        } catch {
          placed = false
        }
        // DSH #6 M6: where it is listed is no reason to drop the follow-up: the last try goes without it.
        if (!placed) {
          const problem = `could not place session ${sessionId} into its workspace`
          if ((first.attempts ?? 0) < AFTERCARE_ATTEMPTS - 1) throw new Error(problem)
          this.engine.warn(`${problem}; it is prompted all the same`)
        }
        this.unplaced.delete(sessionId)
      }
      // R1: placement may have waited on the host registry; if this engine was unloaded or lost duty meanwhile,
      // leave the persisted state at prompting:false so the next holder retries placement and sends the full prompt.
      if (this.unloaded || !this.held()) return
      // Persist "prompting" only after placement succeeded and before the prompt is sent. A crash before this point
      // leaves placementPending + prompting:false, so the next holder places the session and sends the full prompt.
      const ready = this.cloneState()
      const readyItem = ready.pending.find(entry => entry.chainId === chainId)
      if (readyItem === undefined) return
      readyItem.sessionId = sessionId
      readyItem.requestId = requestId
      readyItem.deliveringAt = now
      readyItem.placementPending = false
      readyItem.prompting = true
      if (!this.commit(ready)) {
        this.scheduleRetry()
        return
      }
      if (this.unloaded || !this.held()) return
      await controller.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]))
      if (this.unloaded || !this.held()) return
      // The prompt went out: move the entry to triggered/active, adopted in memory only when the write succeeded.
      const done = this.cloneState()
      done.pending = done.pending.filter(item => item.chainId !== chainId)
      const triggeredAt = new Date().toISOString()
      done.triggered[chainId] = { sessionId, requestId, triggeredAt }
      const ids = Object.keys(done.triggered)
      for (const old of ids.slice(0, Math.max(0, ids.length - TRIGGERED_KEPT))) delete done.triggered[old]
      done.active = { chainId, sessionId, startedAt: triggeredAt, requestId }
      if (!this.commit(done)) {
        // F09: the prompt went out but its outcome could not be written: the persisted "delivering" entry stays and
        // the retry asks the same session to continue (never the full prompt again).
        this.engine.warn(`could not record the aftercare trigger of ${chainId}; a follow-up question will confirm it`)
        this.scheduleRetry()
        return
      }
      this.sawRunning = false
      this.engine.noteAftercare?.(chainId, { sessionId, startedAt: this.state.active.startedAt, outcome: 'running' }, true)
      this.armOverdue()
    } catch (error) {
      // F09: a disposed/lost-duty engine must not consume an attempt or overwrite the new holder's state with its
      // stale snapshot when a create/prompt it started is aborted by the unload.
      if (!this.unloaded && this.held()) next = this.failTrigger(chainId, error)
    } finally {
      if (this.abort === abort) this.abort = null
      this.pumping = false
      if (this.releaseAfterPump) {
        this.releaseAfterPump = false
        this.releaseDutyNow()
      }
    }
    if (next) void this.pump()
  }

  /**
   * F09: a create/prompt/place failure. The attempts, the moved-to-the-back entry and the give-up record are built
   * on a copy and adopted only once written; a failed save keeps the previous state and retries later.
   * @private
   * @returns {boolean} whether the next queued chain may start now.
   */
  failTrigger(chainId, error) {
    if (this.unloaded || !this.held()) return false
    const reason = error instanceof Error ? error.message : String(error)
    this.engine.warn(`could not trigger aftercare for ${chainId}: ${reason}`)
    const failed = this.cloneState()
    const item = failed.pending.find(entry => entry.chainId === chainId)
    if (item === undefined) return false
    item.attempts = (item.attempts ?? 0) + 1
    item.lastError = reason
    // The delivery attempt is over: the session stays recorded, so the next try only asks it to continue.
    item.requestId = null
    item.deliveringAt = null
    item.prompting = false
    failed.pending = failed.pending.filter(entry => entry.chainId !== chainId)
    if (item.attempts >= AFTERCARE_ATTEMPTS) {
      // L04: given up: the chain is not tried again, the person hears about it, and the next chain goes on now.
      failed.triggered[chainId] = { sessionId: item.sessionId ?? null, failedAt: new Date().toISOString() }
      const ids = Object.keys(failed.triggered)
      for (const old of ids.slice(0, Math.max(0, ids.length - TRIGGERED_KEPT))) delete failed.triggered[old]
      if (!this.commit(failed)) {
        this.scheduleRetry()
        return false
      }
      this.engine.noteAftercare?.(chainId, { sessionId: item.sessionId ?? null, outcome: 'failed', attempts: item.attempts, reason: reason.slice(0, 300), endedAt: new Date().toISOString() }, true)
      return true
    }
    // L04: a chain that failed goes to the back, so a later chain is not held behind its retries.
    failed.pending.push(item)
    if (!this.commit(failed)) {
      this.scheduleRetry()
      return false
    }
    this.scheduleRetry()
    return false
  }

  /** L04: a run still going when its time is up lets the queue go on and becomes a to-do. */
  armOverdue() {
    this.stopOverdue()
    const active = this.state.active
    if (this.unloaded || active === null || !this.onDuty) return
    const left = Date.parse(active.startedAt) + this.timeoutMs - Date.now()
    this.overdue = setTimeout(() => {
      this.overdue = null
      this.fireOverdue(active)
    }, Number.isFinite(left) ? Math.max(0, left) : this.timeoutMs)
    this.overdue.unref?.()
  }

  /** @private F09: the timeout fired; the overdue record replaces the active slot only once its write succeeded. */
  fireOverdue(active) {
    if (!this.held()) return
    if (this.state.active?.sessionId !== active.sessionId) return
    const overdueAt = new Date().toISOString()
    const next = this.cloneState()
    next.overdue = [...next.overdue, { chainId: active.chainId, sessionId: active.sessionId, overdueAt, sawRunning: this.sawRunning }].slice(-OVERDUE_KEPT)
    next.active = null
    if (!this.commit(next)) {
      this.engine.warn(`could not record the overdue aftercare session ${active.sessionId}`)
      this.overdue = setTimeout(() => {
        this.overdue = null
        this.fireOverdue(active)
      }, this.retryMs)
      this.overdue.unref?.()
      return
    }
    // P28: the session is let go but still watched: when it ends later it is archived like one that ended in time.
    this.engine.noteAftercare?.(active.chainId, { outcome: 'timeout', timeoutMs: this.timeoutMs, overdueAt })
    this.sawRunning = false
    void this.pump()
  }

  /** Stop the timeout of the active run. */
  stopOverdue() {
    if (this.overdue !== null) clearTimeout(this.overdue)
    this.overdue = null
  }

  /** Retry a failed trigger later instead of dropping the chain; DSH #6 M5: or a resume that could not be recorded. */
  scheduleRetry(again = () => this.pump()) {
    if (!this.held() || this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.unloaded) return
      void again()
    }, this.retryMs)
    this.timer.unref?.()
  }

  /** A turn ended on the follow-up session: let the next finished chain start. */
  noteEvent(session, event) {
    if (event?.type !== 'turn/end') return
    if (!this.held()) return
    const late = this.state.overdue.find(entry => entry.sessionId === session?.id)
    if (late !== undefined) this.finishOverdue(late)
    if (this.state.active === null || session?.id !== this.state.active.sessionId) return
    this.finishActive()
  }

  /** The follow-up session's own running→idle cycle ends its slot as well. */
  noteStatus(agent, status) {
    if (!this.held()) return
    const late = this.state.overdue.find(entry => entry.sessionId === agent?.id)
    if (late !== undefined) {
      if (status === 'running' && late.sawRunning !== true) {
        const next = this.cloneState()
        const item = next.overdue.find(entry => entry.sessionId === late.sessionId && entry.overdueAt === late.overdueAt)
        if (item !== undefined) {
          item.sawRunning = true
          this.commit(next)
        }
      } else if (status === 'idle' && late.sawRunning === true) this.finishOverdue(late)
    }
    if (this.state.active === null || agent?.id !== this.state.active.sessionId) return
    if (status === 'running') this.sawRunning = true
    else if (status === 'idle' && this.sawRunning) this.finishActive()
  }

  /** A disposed follow-up session frees the slot (and any unsent prompt can be re-created). */
  sessionDisposed(sessionId) {
    if (!this.held()) return
    let changed = false
    let activeCleared = false
    const next = this.cloneState()
    for (const entry of next.pending) {
      if (entry.sessionId === sessionId) {
        // The session is gone: the entry goes back to a fresh session and its full prompt.
        entry.sessionId = null
        entry.requestId = null
        entry.deliveringAt = null
        changed = true
      }
    }
    if (next.overdue.some(entry => entry.sessionId === sessionId)) {
      next.overdue = next.overdue.filter(entry => entry.sessionId !== sessionId)
      changed = true
    }
    if (next.active?.sessionId === sessionId) {
      next.active = null
      activeCleared = true
      changed = true
    }
    if (changed && !this.commit(next)) return
    if (activeCleared) {
      this.sawRunning = false
      this.stopOverdue()
    }
    if (this.state.active === null) void this.pump()
  }

  /** Clear the active slot and move on to the next queued chain. */
  finishActive() {
    const ended = this.state.active
    if (ended === null || ended === undefined) return
    const next = this.cloneState()
    next.active = null
    if (!this.commit(next)) {
      this.engine.warn(`could not record the end of the aftercare run of ${ended.chainId}`)
      return
    }
    this.sawRunning = false
    this.stopOverdue()
    this.engine.noteAftercare?.(ended.chainId, { outcome: 'done', endedAt: new Date().toISOString() })
    // L01: its run is over: it leaves the sidebar, and the chain detail still opens it.
    void this.engine.archiveSession?.(ended.sessionId)
    void this.pump()
  }

  /**
   * P28: a follow-up that timed out ended after all: it is archived (the chain detail still lists it) and its timeout
   * to-do goes, since there is nothing left to look into. The follow-up holding the slot now is not touched.
   * @param {{ chainId: string, sessionId: string, overdueAt?: string }} entry - the overdue record.
   */
  finishOverdue(entry) {
    const index = this.state.overdue.findIndex(item => item.chainId === entry.chainId && item.sessionId === entry.sessionId && item.overdueAt === entry.overdueAt)
    if (index < 0) return
    const next = this.cloneState()
    next.overdue = next.overdue.filter(item => !(item.chainId === entry.chainId && item.sessionId === entry.sessionId && item.overdueAt === entry.overdueAt))
    if (!this.commit(next)) {
      this.engine.warn(`could not record the end of the overdue aftercare session ${entry.sessionId}`)
      return
    }
    this.engine.noteAftercare?.(entry.chainId, { outcome: 'done', endedAt: new Date().toISOString() })
    void this.engine.archiveSession?.(entry.sessionId)
  }

  /**
   * On plugin start (only while this relayd holds the duty): catch up with done chains that never reached the queue,
   * then retry whatever was pending. L04 (native-20): a run still active then was cut off by the Host stopping (its
   * turn end would have cleared the slot), so the session is told to go on; when that cannot be sent, the slot is
   * freed and the person gets a to-do. F09: the resume prompt's requestId/time are persisted first, and its outcome
   * is adopted only after the write succeeded.
   */
  async resume() {
    if (this.unloaded) return
    if (!this.ensureDuty()) return
    // F09: compensation for done chains whose enqueue was lost or that another relayd finished while not on duty.
    this.sweep()
    // P28: a timed-out session still running after the restart will report only its idle: count it as seen running.
    for (const entry of this.state.overdue) {
      if (this.engine.ctx.get('agents')?.get?.(entry.sessionId)?.status === 'running') entry.sawRunning = true
    }
    const active = this.state.active
    if (active !== null) {
      const live = this.engine.ctx.get('agents')?.get?.(active.sessionId)
      if (live?.status === 'running') this.armOverdue()
      else {
        // F09: a resume attempt persisted before an unload/crash is retried under the same requestId.
        const requestId = typeof active.resuming?.requestId === 'string' && active.resuming.requestId.length > 0 ? active.resuming.requestId : `relay-aftercare-${active.chainId}-resume-${randomUUID().slice(0, 8)}`
        const resuming = this.cloneState()
        resuming.active = { ...resuming.active, resuming: { requestId, at: new Date().toISOString() } }
        if (!this.commit(resuming)) {
          this.engine.warn(`could not record the resumed aftercare of ${active.sessionId}; it was not prompted`)
          this.scheduleRetry(() => this.resume())
          return
        }
        try {
          const controller = this.engine.ctx.get('sessionController')
          if (typeof controller?.prompt !== 'function') throw new Error('sessionController is unavailable')
          await controller.prompt({
            requestId,
            sessionId: active.sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: `【任务链结束触发】宿主重启打断了这次跟进（chainId: ${active.chainId}）。接着把上面的跟进任务做完；已经做完就直接说做完了。` }],
          }, AbortSignal.timeout(60_000))
          if (this.unloaded || !this.held()) return
          const resumedAt = new Date().toISOString()
          const done = this.cloneState()
          if (done.active?.sessionId !== active.sessionId) return
          done.active = { ...done.active, startedAt: resumedAt, requestId }
          delete done.active.resuming
          if (!this.commit(done)) {
            this.engine.warn(`could not record the resumed aftercare of ${active.sessionId}; it is asked again`)
            this.scheduleRetry(() => this.resume())
            return
          }
          this.sawRunning = false
          this.engine.noteAftercare?.(active.chainId, { outcome: 'running', resumedAt })
          this.armOverdue()
        } catch (error) {
          const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300)
          this.engine.warn(`could not resume the aftercare session ${active.sessionId}: ${reason}`)
          if (this.unloaded || !this.held()) return
          const failed = this.cloneState()
          if (failed.active?.sessionId !== active.sessionId) return
          failed.active = null
          if (!this.commit(failed)) {
            this.scheduleRetry(() => this.resume())
            return
          }
          this.engine.noteAftercare?.(active.chainId, { outcome: 'interrupted', reason, endedAt: new Date().toISOString() })
          this.sawRunning = false
        }
      }
    }
    void this.pump()
  }

  /**
   * Stop timers with the plugin. An idle trigger gives up the duty at once; one with an in-flight create/prompt keeps
   * it until that work settles (aborting a prompt), so the created session is recorded under the claim before the next
   * holder can take over. The durable state stays for the next holder.
   */
  dispose() {
    this.unloaded = true
    this.stopTimers()
    if (this.claimTimer !== null) clearTimeout(this.claimTimer)
    this.claimTimer = null
    if (this.pumping) {
      this.releaseAfterPump = true
      try { this.abort?.abort() } catch { /* already settled */ }
      return true
    }
    this.releaseDutyNow()
    return false
  }
}
