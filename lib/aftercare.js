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
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { relayHome } from './home.js'

/** How many handled chain ids are kept for duplicate suppression. */
const TRIGGERED_KEPT = 200
/** Delay before retrying a failed session create or prompt. */
const DEFAULT_RETRY_MS = 60_000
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
    overdue: Array.isArray(value.overdue) ? value.overdue.filter(entry => entry !== null && typeof entry === 'object' && typeof entry.chainId === 'string' && typeof entry.sessionId === 'string') : [],
  }
}

export class AftercareTrigger {
  /**
   * @param {object} engine - the relay engine.
   * @param {{ home?: string, retryMs?: number }} [options] - test seams.
   */
  constructor(engine, options = {}) {
    this.engine = engine
    this.home = options.home ?? join(relayHome(), 'aftercare')
    this.stateFile = join(this.home, 'trigger.json')
    this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS
    this.timeoutMs = options.timeoutMs ?? AFTERCARE_TIMEOUT_MS
    this.overdue = null
    this.state = emptyState()
    this.unloaded = false
    this.pumping = false
    this.sawRunning = false
    this.timer = null
    this.load()
  }

  /** Read the saved state; a missing or corrupt file starts empty with a warning. */
  load() {
    if (!existsSync(this.stateFile)) return
    try {
      this.state = stateOf(JSON.parse(readFileSync(this.stateFile, 'utf8')))
    } catch (error) {
      this.state = emptyState()
      this.engine.warn(`could not read aftercare state ${this.stateFile}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Write the state atomically; a failed write is a warning, never a throw. */
  save() {
    try {
      mkdirSync(this.home, { recursive: true })
      writeFileSync(`${this.stateFile}.tmp`, `${JSON.stringify({ ...this.state, updatedAt: new Date().toISOString() }, null, 2)}\n`)
      renameSync(`${this.stateFile}.tmp`, this.stateFile)
      return true
    } catch (error) {
      this.engine.warn(`could not write aftercare state ${this.stateFile}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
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
   * Queue one finished chain. Called from completeChain; duplicate calls and
   * chains already handled are ignored.
   * @param {object} chain - done chain record.
   * @param {object} store - its store.
   * @param {string} [evidence] - completion evidence.
   */
  enqueue(chain, store, evidence) {
    if (this.unloaded) return
    const chainId = chain.chainId
    if (typeof chainId !== 'string' || chainId.length === 0) return
    if (this.state.triggered[chainId] !== undefined) return
    if (this.state.pending.some(entry => entry.chainId === chainId)) return
    const now = new Date().toISOString()
    this.state.pending.push({
      chainId,
      cwd: chain.cwd ?? store.cwd ?? null,
      truthDir: store.truthDir ?? null,
      finishedAt: now,
      evidence: typeof evidence === 'string' ? evidence : null,
      enqueuedAt: now,
      attempts: 0,
      lastError: null,
      sessionId: null,
    })
    this.save()
    void this.pump()
  }

  /** Launch the next pending trigger unless a follow-up session is active. */
  async pump() {
    if (this.unloaded || this.pumping || this.state.active !== null) return
    const entry = this.state.pending[0]
    if (entry === undefined) return
    this.pumping = true
    let next = false
    try {
      const prompt = this.readPrompt()
      const controller = this.engine.ctx.get('sessionController')
      if (typeof controller?.create !== 'function' || typeof controller?.prompt !== 'function') throw new Error('sessionController is unavailable')
      let sessionId = typeof entry.sessionId === 'string' && entry.sessionId.length > 0 ? entry.sessionId : null
      if (sessionId === null) {
        const cwd = String(this.engine.config.aftercareCwd ?? '').trim() || entry.cwd || undefined
        const preset = String(this.engine.config.aftercareAgentPreset ?? '').trim()
        const created = await controller.create({ ...(cwd === undefined ? {} : { cwd }), ...(preset.length === 0 ? {} : { agentPreset: preset }) })
        sessionId = created?.sessionId
        if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('sessionController.create returned no sessionId')
        entry.sessionId = sessionId
        this.save()
        // L01: the follow-up sits in the workspace it works in, not under "Ungrouped".
        await this.engine.placeSession?.(sessionId, cwd)
      }
      if (this.unloaded) return
      await controller.prompt({
        requestId: `relay-aftercare-${entry.chainId}-${randomUUID().slice(0, 8)}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: this.renderPrompt(prompt, entry) }],
      }, AbortSignal.timeout(60_000))
      if (this.unloaded) return
      this.state.pending = this.state.pending.filter(item => item.chainId !== entry.chainId)
      this.state.triggered[entry.chainId] = { sessionId, triggeredAt: new Date().toISOString() }
      const ids = Object.keys(this.state.triggered)
      for (const old of ids.slice(0, Math.max(0, ids.length - TRIGGERED_KEPT))) delete this.state.triggered[old]
      this.state.active = { chainId: entry.chainId, sessionId, startedAt: new Date().toISOString() }
      this.sawRunning = false
      this.save()
      this.engine.noteAftercare?.(entry.chainId, { sessionId, startedAt: this.state.active.startedAt, outcome: 'running' }, true)
      this.armOverdue()
    } catch (error) {
      entry.attempts = (entry.attempts ?? 0) + 1
      entry.lastError = error instanceof Error ? error.message : String(error)
      this.engine.warn(`could not trigger aftercare for ${entry.chainId}: ${entry.lastError}`)
      this.state.pending = this.state.pending.filter(item => item !== entry)
      if (entry.attempts >= AFTERCARE_ATTEMPTS) {
        // L04: given up: the chain is not tried again, the person hears about it, and the next chain goes on now.
        this.state.triggered[entry.chainId] = { sessionId: entry.sessionId, failedAt: new Date().toISOString() }
        this.engine.noteAftercare?.(entry.chainId, { sessionId: entry.sessionId, outcome: 'failed', attempts: entry.attempts, reason: entry.lastError.slice(0, 300), endedAt: new Date().toISOString() }, true)
        next = true
      } else {
        // L04: a chain that failed goes to the back, so a later chain is not held behind its retries.
        this.state.pending.push(entry)
        this.scheduleRetry()
      }
      this.save()
    } finally {
      this.pumping = false
    }
    if (next) void this.pump()
  }

  /** L04: a run still going when its time is up lets the queue go on and becomes a to-do. */
  armOverdue() {
    this.stopOverdue()
    const active = this.state.active
    if (this.unloaded || active === null) return
    const left = Date.parse(active.startedAt) + this.timeoutMs - Date.now()
    this.overdue = setTimeout(() => {
      this.overdue = null
      if (this.state.active?.sessionId !== active.sessionId) return
      const overdueAt = new Date().toISOString()
      this.engine.noteAftercare?.(active.chainId, { outcome: 'timeout', timeoutMs: this.timeoutMs, overdueAt })
      // P28: the session is let go but still watched: when it ends later it is archived like one that ended in time.
      this.state.overdue = [...this.state.overdue, { chainId: active.chainId, sessionId: active.sessionId, overdueAt, sawRunning: this.sawRunning }].slice(-OVERDUE_KEPT)
      this.state.active = null
      this.sawRunning = false
      this.save()
      void this.pump()
    }, Number.isFinite(left) ? Math.max(0, left) : this.timeoutMs)
    this.overdue.unref?.()
  }

  /** Stop the timeout of the active run. */
  stopOverdue() {
    if (this.overdue !== null) clearTimeout(this.overdue)
    this.overdue = null
  }

  /** Retry a failed trigger later instead of dropping the chain. */
  scheduleRetry() {
    if (this.unloaded || this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.pump()
    }, this.retryMs)
    this.timer.unref?.()
  }

  /** A turn ended on the follow-up session: let the next finished chain start. */
  noteEvent(session, event) {
    if (event?.type !== 'turn/end') return
    const late = this.state.overdue.find(entry => entry.sessionId === session?.id)
    if (late !== undefined) this.finishOverdue(late)
    if (this.state.active === null || session?.id !== this.state.active.sessionId) return
    this.finishActive()
  }

  /** The follow-up session's own running→idle cycle ends its slot as well. */
  noteStatus(agent, status) {
    const late = this.state.overdue.find(entry => entry.sessionId === agent?.id)
    if (late !== undefined) {
      if (status === 'running' && late.sawRunning !== true) { late.sawRunning = true; this.save() }
      else if (status === 'idle' && late.sawRunning === true) this.finishOverdue(late)
    }
    if (this.state.active === null || agent?.id !== this.state.active.sessionId) return
    if (status === 'running') this.sawRunning = true
    else if (status === 'idle' && this.sawRunning) this.finishActive()
  }

  /** A disposed follow-up session frees the slot (and any unsent prompt can be re-created). */
  sessionDisposed(sessionId) {
    let changed = false
    for (const entry of this.state.pending) {
      if (entry.sessionId === sessionId) { entry.sessionId = null; changed = true }
    }
    if (this.state.overdue.some(entry => entry.sessionId === sessionId)) {
      this.state.overdue = this.state.overdue.filter(entry => entry.sessionId !== sessionId)
      changed = true
    }
    if (this.state.active?.sessionId === sessionId) {
      this.state.active = null
      this.sawRunning = false
      this.stopOverdue()
      changed = true
    }
    if (changed) this.save()
    if (this.state.active === null) void this.pump()
  }

  /** Clear the active slot and move on to the next queued chain. */
  finishActive() {
    const ended = this.state.active
    this.state.active = null
    this.sawRunning = false
    this.stopOverdue()
    this.save()
    if (ended !== null) {
      this.engine.noteAftercare?.(ended.chainId, { outcome: 'done', endedAt: new Date().toISOString() })
      // L01: its run is over: it leaves the sidebar, and the chain detail still opens it.
      void this.engine.archiveSession?.(ended.sessionId)
    }
    void this.pump()
  }

  /**
   * P28: a follow-up that timed out ended after all: it is archived (the chain detail still lists it) and its timeout
   * to-do goes, since there is nothing left to look into. The follow-up holding the slot now is not touched.
   * @param {{ chainId: string, sessionId: string }} entry - the overdue record.
   */
  finishOverdue(entry) {
    this.state.overdue = this.state.overdue.filter(item => item !== entry)
    this.save()
    this.engine.noteAftercare?.(entry.chainId, { outcome: 'done', endedAt: new Date().toISOString() })
    void this.engine.archiveSession?.(entry.sessionId)
  }

  /**
   * On plugin start: retry whatever was pending. L04 (native-20): a run still active then was cut off by the Host
   * stopping (its turn end would have cleared the slot), so the session is told to go on; when that cannot be sent,
   * the slot is freed and the person gets a to-do.
   */
  async resume() {
    if (this.unloaded) return
    // P28: a timed-out session still running after the restart will report only its idle: count it as seen running.
    for (const entry of this.state.overdue) {
      if (this.engine.ctx.get('agents')?.get?.(entry.sessionId)?.status === 'running') entry.sawRunning = true
    }
    const active = this.state.active
    if (active !== null) {
      const live = this.engine.ctx.get('agents')?.get?.(active.sessionId)
      if (live?.status === 'running') this.armOverdue()
      else {
        try {
          const controller = this.engine.ctx.get('sessionController')
          if (typeof controller?.prompt !== 'function') throw new Error('sessionController is unavailable')
          await controller.prompt({
            requestId: `relay-aftercare-${active.chainId}-resume-${randomUUID().slice(0, 8)}`,
            sessionId: active.sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: `【任务链结束触发】宿主重启打断了这次跟进（chainId: ${active.chainId}）。接着把上面的跟进任务做完；已经做完就直接说做完了。` }],
          }, AbortSignal.timeout(60_000))
          if (this.unloaded) return
          this.state.active = { ...active, startedAt: new Date().toISOString() }
          this.sawRunning = false
          this.save()
          this.engine.noteAftercare?.(active.chainId, { outcome: 'running', resumedAt: this.state.active.startedAt })
          this.armOverdue()
        } catch (error) {
          const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300)
          this.engine.warn(`could not resume the aftercare session ${active.sessionId}: ${reason}`)
          this.engine.noteAftercare?.(active.chainId, { outcome: 'interrupted', reason, endedAt: new Date().toISOString() })
          this.state.active = null
          this.sawRunning = false
          this.save()
        }
      }
    }
    void this.pump()
  }

  /** Stop timers with the plugin; the durable state stays for the next start. */
  dispose() {
    this.unloaded = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.stopOverdue()
  }
}
