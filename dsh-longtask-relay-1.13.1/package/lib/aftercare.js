/**
 * Event-driven follow-up after a chain is done.
 *
 * A finished chain is queued once; one fresh session at a time receives the
 * configured prompt with the chain facts. Pending and already-triggered chains
 * survive a reload in `<DSH_HOME>/longtask-relay/aftercare/trigger.json`, so a
 * failed create/prompt is retried and a second finished chain waits its turn.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { relayHome } from './home.js'

/** How many handled chain ids are kept for duplicate suppression. */
const TRIGGERED_KEPT = 200
/** Delay before retrying a failed session create or prompt. */
const DEFAULT_RETRY_MS = 60_000

/** The empty durable state. */
function emptyState() {
  return { version: 1, active: null, pending: [], triggered: {} }
}

/** Only a well-formed state object is loaded; anything else starts empty. */
function stateOf(value) {
  if (value === null || typeof value !== 'object') return emptyState()
  return {
    version: 1,
    active: value.active !== null && typeof value.active === 'object' && typeof value.active?.chainId === 'string' && typeof value.active?.sessionId === 'string' ? value.active : null,
    pending: Array.isArray(value.pending) ? value.pending.filter(entry => entry !== null && typeof entry === 'object' && typeof entry.chainId === 'string') : [],
    triggered: value.triggered !== null && typeof value.triggered === 'object' && !Array.isArray(value.triggered) ? value.triggered : {},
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
    } catch (error) {
      entry.attempts = (entry.attempts ?? 0) + 1
      entry.lastError = error instanceof Error ? error.message : String(error)
      this.save()
      this.engine.warn(`could not trigger aftercare for ${entry.chainId}: ${entry.lastError}`)
      this.scheduleRetry()
    } finally {
      this.pumping = false
    }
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
    if (event?.type !== 'turn/end' || this.state.active === null || session?.id !== this.state.active.sessionId) return
    this.finishActive()
  }

  /** The follow-up session's own running→idle cycle ends its slot as well. */
  noteStatus(agent, status) {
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
    if (this.state.active?.sessionId === sessionId) {
      this.state.active = null
      this.sawRunning = false
      changed = true
    }
    if (changed) this.save()
    if (this.state.active === null) void this.pump()
  }

  /** Clear the active slot and move on to the next queued chain. */
  finishActive() {
    this.state.active = null
    this.sawRunning = false
    this.save()
    void this.pump()
  }

  /** On plugin start: drop a stale active slot and retry whatever was pending. */
  resume() {
    if (this.unloaded) return
    if (this.state.active !== null) {
      const live = this.engine.ctx.get('agents')?.get?.(this.state.active.sessionId)
      if (live === undefined || live.status === 'idle') {
        this.state.active = null
        this.sawRunning = false
        this.save()
      }
    }
    void this.pump()
  }

  /** Stop timers with the plugin; the durable state stays for the next start. */
  dispose() {
    this.unloaded = true
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
  }
}
