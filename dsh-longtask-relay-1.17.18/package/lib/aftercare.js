/**
 * Manual follow-up after a chain is done: a person triggers it from the panel.
 *
 * A finished chain is queued only when the panel asks for it (engine.triggerAftercare); one fresh session at a time
 * receives the configured prompt with the chain facts. Pending and already-triggered chains survive a reload in
 * `<DSH_HOME>/longtask-relay/aftercare/trigger.json`, so a failed create/prompt is retried and a second triggered
 * chain waits its turn.
 *
 * L04 (native-20): one follow-up never holds the queue for good. A run still going after AFTERCARE_TIMEOUT_MS lets
 * the next chain start; a chain whose session could not be opened or prompted after AFTERCARE_ATTEMPTS tries is given
 * up; a run a Host restart cut off is told to go on. Each of these is written on the finished chain
 * (`chain.aftercare`) and waits in the to-dos until a person dismisses it.
 *
 * F09: only the relayd holding the aftercare duty (a claim of `engine.claims` named after this aftercare home) owns
 * the shared state: it alone resumes, pumps, reacts to session events and adopts the manual trigger requests another
 * relayd leaves for it. State is written under a unique temporary name and a candidate state is adopted in memory only
 * after the write succeeded; "delivering" (session, requestId, time) is persisted before a prompt goes out, so a
 * reload, crash or failed save asks the same session to go on, or to start if the task never reached it (DSH #6 L6).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { relayHome } from './home.js'
import { codeFingerprintAsync } from './verify.js'

/** The installed package directory: the deep review prompt lives inside it and its source is what that tier reviews. */
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** The built-in prompt for the deep code review tier. */
const DEEP_PROMPT_FILE = join(PLUGIN_ROOT, 'prompts', 'aftercare-deep-review.md')
/** DSH #8 Q3: the built-in retrospective, for when no prompt file is configured. */
const NORMAL_PROMPT_FILE = join(PLUGIN_ROOT, 'prompts', 'aftercare-review.md')
/** DSH #8 Q2: the built-in walk through what the chain delivered. */
const WALK_PROMPT_FILE = join(PLUGIN_ROOT, 'prompts', 'delivery-walk.md')
/**
 * The manual tiers and where each keeps its record on the chain: the retrospective of the run, the deep code review of
 * this plugin, and (DSH #8 Q2) the walk through what the chain delivered.
 */
export const AFTERCARE_FIELDS = { normal: 'aftercare', deep: 'aftercareDeep', walk: 'aftercareWalk' }
const levelOf = value => (Object.hasOwn(AFTERCARE_FIELDS, value) ? value : 'normal')
/** The chain's field of a tier. */
export const aftercareField = level => AFTERCARE_FIELDS[levelOf(level)]
/** What each tier is called, and what its retry button says. */
const NOUNS = { normal: ['复盘', '重试复盘'], deep: ['深度审查', '重试深度审查'], walk: ['交付走查', '重试走查'] }
/** Old state keys are chainIds (normal tier); the other tiers share the map under a suffix. */
const triggerKey = (chainId, level) => (levelOf(level) === 'normal' ? chainId : `${chainId}:${level}`)
/**
 * Whether a tier already run may run again: a failed one, and (DSH #8 Q3) a retrospective when a defect was registered
 * after it, since where that one slipped through is what the retrospective finds out.
 */
const mayRepeat = (prior, chain, level) => typeof prior?.failedAt === 'string'
  || (levelOf(level) === 'normal' && Object.values(chain?.defects ?? {}).some(defect => String(defect?.at ?? '') > String(prior?.triggeredAt ?? '')))

/** How many handled chain ids are kept for duplicate suppression. */
const TRIGGERED_KEPT = 200
/** Delay before retrying a failed session create or prompt. */
const DEFAULT_RETRY_MS = 60_000
/** F09: how often a relayd without the aftercare duty tries to take it over. */
const DEFAULT_CLAIM_MS = 15_000
/** How often the duty holder looks for manual trigger requests left by another relayd. */
const DEFAULT_REQUEST_MS = 1_000
/** L04: how long one follow-up run may hold the queue before the next finished chain starts anyway. */
export const AFTERCARE_TIMEOUT_MS = 60 * 60_000
/** L04: failed creates or prompts of one chain before its follow-up is given up. */
export const AFTERCARE_ATTEMPTS = 3
/** Outcomes a person is told about (a to-do until dismissed). */
const AFTERCARE_FAULTS = new Set(['timeout', 'failed', 'interrupted', 'no-result', 'cut'])
/** DSH #8 Q2: how a walk's run stopped short, or undefined when its turn ended by itself. */
const cutShort = (reason) => {
  if (reason == null || reason.kind === 'completed') return undefined
  if (reason.kind === 'error') return `模型报错${typeof reason.error?.code === 'string' ? `（${reason.error.code}）` : ''}`
  return { aborted: '被停止', restart: '宿主重启打断', disposed: '会话被关闭' }[reason.kind] ?? `没有正常结束（${reason.kind}）`
}
/** P28: timed-out follow-up sessions kept so they are still archived when they end. */
const OVERDUE_KEPT = 50

/**
 * The to-do text for a follow-up that went wrong, or null when there is nothing to tell.
 * @param {object|null|undefined} aftercare - the finished chain's `aftercare` record.
 * @returns {string|null}
 */
export function aftercareFaultText(aftercare, level = 'normal') {
  if (aftercare == null || !AFTERCARE_FAULTS.has(aftercare.outcome) || aftercare.dismissedAt != null) return null
  const [noun, retry] = NOUNS[levelOf(level)]
  const session = typeof aftercare.sessionId === 'string' ? `${noun}会话 ${aftercare.sessionId.slice(0, 16)}` : `${noun}会话`
  if (aftercare.outcome === 'timeout') return `链结束后的${session}跑了 ${Math.round((aftercare.timeoutMs ?? AFTERCARE_TIMEOUT_MS) / 60_000)} 分钟还没结束，已不再占着复盘队列，后面触发的复盘照常开始；去会话里看看它是不是卡在审批或提问上`
  if (aftercare.outcome === 'failed') return `链结束后的${session}没能开始（试了 ${aftercare.attempts ?? AFTERCARE_ATTEMPTS} 次）：${aftercare.reason ?? ''}；修好后可以在链页面点「${retry}」`
  if (aftercare.outcome === 'cut') return `${session}中途停了：${aftercare.reason ?? ''}；只收到停下之前写好的部分，可以在链页面点「${retry}」重走一遍`
  if (aftercare.outcome === 'no-result') return `${session}结束了，但没有可用的结果：${aftercare.reason ?? ''}；去会话里看它做到哪，或在链页面点「${retry}」`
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
   * @param {{ home?: string, retryMs?: number, claimMs?: number, requestMs?: number }} [options] - test seams.
   */
  constructor(engine, options = {}) {
    this.engine = engine
    this.home = options.home ?? join(relayHome(), 'aftercare')
    this.stateFile = join(this.home, 'trigger.json')
    this.requestsDir = join(this.home, 'requests')
    this.retryMs = options.retryMs ?? DEFAULT_RETRY_MS
    this.timeoutMs = options.timeoutMs ?? AFTERCARE_TIMEOUT_MS
    // F09: how often a relayd without the duty looks again, and how often the duty holder looks at manual requests.
    this.claimMs = options.claimMs ?? DEFAULT_CLAIM_MS
    this.requestMs = options.requestMs ?? DEFAULT_REQUEST_MS
    // The duty is one per aftercare home, so two relayds on the same data never drive the same queue.
    this.duty = `aftercare-${createHash('sha256').update(resolve(this.home)).digest('hex').slice(0, 12)}`
    this.onDuty = false
    this.claimTimer = null
    this.requestTimer = null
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
        this.scheduleRequests()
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

  /** Stop the retry, timeout and request timers (losing the duty or unloading). */
  stopTimers() {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.stopOverdue()
    if (this.requestTimer !== null) clearTimeout(this.requestTimer)
    this.requestTimer = null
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

  /** The duty holder's periodic look for manual requests left by another relayd. */
  scheduleRequests() {
    if (this.unloaded || !this.onDuty || this.requestTimer !== null) return
    this.requestTimer = setTimeout(() => {
      this.requestTimer = null
      if (!this.held()) return
      try {
        this.processRequests()
      } catch (error) {
        this.engine.warn(`could not read aftercare requests: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.scheduleRequests()
    }, this.requestMs)
    this.requestTimer.unref?.()
  }

  /**
   * Whether the shared state already holds this chain for one tier: queued, active, overdue, or triggered without a
   * failure.
   * @param {string} chainId - chain identity.
   * @param {object} [state] - durable state to look at; defaults to the adopted one.
   * @param {'normal'|'deep'|'walk'} [level] - the tier.
   * @param {object} [chain] - chain record, for what was registered since.
   * @returns {boolean}
   */
  handled(chainId, state = this.state, level = 'normal', chain = undefined) {
    const want = levelOf(level)
    const entry = state.triggered?.[triggerKey(chainId, want)]
    if (entry !== undefined && !mayRepeat(entry, chain, want)) return true
    return (state.active?.chainId === chainId && levelOf(state.active.level) === want)
      || state.pending.some(item => item.chainId === chainId && levelOf(item.level) === want)
      || state.overdue.some(item => item.chainId === chainId && levelOf(item.level) === want)
  }

  /** The durable state as last written by its duty holder, or null when it cannot be read right now. */
  readShared() {
    if (!existsSync(this.stateFile)) return emptyState()
    try {
      return stateOf(JSON.parse(readFileSync(this.stateFile, 'utf8')))
    } catch {
      return null
    }
  }

  /** Where one chain's manual request of a tier waits when another relayd holds the duty. */
  requestPath(chainId, level = 'normal') {
    return join(this.requestsDir, `${createHash('sha256').update(triggerKey(chainId, level)).digest('hex')}.json`)
  }

  /** Leave a request for the duty holder; the file is published whole under its final name. */
  writeRequest(request) {
    const path = this.requestPath(request.chainId, request.level)
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
    try {
      mkdirSync(this.requestsDir, { recursive: true })
      writeFileSync(temp, JSON.stringify(request))
      renameSync(temp, path)
      return true
    } catch (error) {
      try { rmSync(temp, { force: true }) } catch { /* the temp file may not exist */ }
      this.engine.warn(`could not write aftercare request ${path}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  /** @private Remove a handled request file; a failure is only a warning (the next pass tries again). */
  dropRequest(file) {
    try {
      rmSync(file, { force: true })
    } catch (error) {
      this.engine.warn(`could not remove aftercare request ${file}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Take up the manual requests left by relayds that did not hold the duty. A request that was queued or already
   * handled is removed; one whose queue state could not be saved stays for the next pass.
   * @returns {number} how many requests were handled.
   */
  processRequests() {
    if (this.unloaded || !this.held()) return 0
    let names = []
    try {
      names = readdirSync(this.requestsDir).filter(name => name.endsWith('.json')).sort()
    } catch {
      return 0
    }
    let handled = 0
    for (const name of names) {
      if (!this.held()) break
      const file = join(this.requestsDir, name)
      let request
      try {
        request = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        this.dropRequest(file)
        continue
      }
      const chainId = request?.chainId
      if (typeof chainId !== 'string' || chainId.length === 0) {
        this.dropRequest(file)
        continue
      }
      let remove = false
      try {
        const store = typeof request.truthDir === 'string' && request.truthDir.length > 0 ? this.engine.storeFor(request.truthDir) : null
        const chain = store?.readChain?.(chainId)
        if (chain == null || chain.status !== 'done') {
          this.engine.warn(`dropping aftercare request for ${chainId}: the chain is not done any more`)
          remove = true
        } else {
          const verdict = this.admit(chain, store, typeof request.evidence === 'string' ? request.evidence : null, levelOf(request.level))
          if (verdict !== 'failed') {
            remove = true
            handled += 1
          }
        }
      } catch (error) {
        this.engine.warn(`could not handle aftercare request for ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (!remove) continue
      this.dropRequest(file)
    }
    return handled
  }

  /**
   * A person triggered the follow-up of a finished chain from the panel. Queue it here when this relayd holds the
   * duty; otherwise leave a request for the duty holder, since another DSH process on the same data may own the queue.
   * @param {object} chain - finished chain record.
   * @param {object} store - its store.
   * @param {string} [evidence] - completion evidence.
   * @param {'normal'|'deep'} [level] - which review tier to queue.
   * @returns {'queued'|'deferred'|'already'|'failed'}
   */
  submit(chain, store, evidence, level = 'normal') {
    if (this.unloaded) return 'failed'
    const chainId = chain?.chainId
    if (typeof chainId !== 'string' || chainId.length === 0) return 'failed'
    const want = levelOf(level)
    if (this.ensureDuty()) {
      const verdict = this.admit(chain, store, evidence, want)
      return verdict === 'queued' ? 'queued' : verdict === 'already' ? 'already' : 'failed'
    }
    const shared = this.readShared()
    if (shared !== null && this.handled(chainId, shared, want, chain)) return 'already'
    return this.writeRequest({
      chainId,
      level: want,
      cwd: chain.cwd ?? store?.cwd ?? null,
      truthDir: store?.truthDir ?? null,
      evidence: typeof evidence === 'string' ? evidence : null,
      requestedAt: new Date().toISOString(),
    }) ? 'deferred' : 'failed'
  }

  /** Read a configured prompt file; relative paths live beside the trigger state. */
  readPromptFile(configured) {
    const file = isAbsolute(configured) ? configured : resolve(this.home, configured)
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    if (text.trim().length === 0) throw new Error(`aftercare prompt ${file} is empty`)
    return text
  }

  /** Read the prompt of one tier: the configured file, or the built-in one. */
  readPrompt(level = 'normal') {
    const { config } = this.engine
    const [configured, builtin] = {
      normal: [config.aftercarePromptFile, NORMAL_PROMPT_FILE],
      deep: [config.aftercareDeepPromptFile, DEEP_PROMPT_FILE],
      walk: ['', WALK_PROMPT_FILE],
    }[levelOf(level)]
    const file = String(configured ?? '').trim()
    return this.readPromptFile(file === '' ? builtin : file)
  }

  /**
   * DSH #8: let a follow-up session write where its prompt sends its report. That directory is outside its workspace, so
   * under the Host's default file policy every write there is denied. The Host keeps the grant
   * with the live session only: it is given again after a reload or a restart.
   * @param {string} sessionId - the follow-up session.
   * @param {string} level - its tier; the retrospective also keeps its state.json beside the reports.
   * @returns {boolean} whether the session was live to receive it.
   */
  allowReports(sessionId, level) {
    const session = this.engine.ctx.get('agents')?.get?.(sessionId)?.session
    if (session === undefined) return false
    try {
      const dir = levelOf(level) === 'normal' ? this.home : join(this.home, 'reports')
      mkdirSync(dir, { recursive: true })
      this.engine.ctx.get('sandboxPolicy')?.registerWritableRoot?.(session, realpathSync.native(dir))
    } catch (error) {
      this.engine.warn(`could not let the follow-up session ${sessionId} write its report: ${error instanceof Error ? error.message : String(error)}`)
    }
    return true
  }

  /**
   * The session whose project a follow-up joins. A chain may run in a worktree that is not a workspace of its own;
   * its head session still belongs to the project the person opened the chain in. Advisory: without the chain record
   * placement falls back to the working directory.
   * @param {{ chainId: string, truthDir?: string|null }} entry - the pending follow-up.
   * @returns {string|undefined} the chain's current session id.
   */
  ownerSessionOf(entry) {
    try {
      if (typeof entry.truthDir !== 'string' || entry.truthDir.length === 0) return undefined
      const chain = this.engine.storeFor?.(entry.truthDir)?.readChain?.(entry.chainId)
      const current = chain?.currentSessionId
      if (typeof current === 'string' && current.length > 0) return current
      const sessions = Array.isArray(chain?.sessions) ? chain.sessions : []
      const last = sessions[sessions.length - 1]?.sessionId
      return typeof last === 'string' && last.length > 0 ? last : undefined
    } catch {
      return undefined
    }
  }

  /** The message a fresh session receives: trigger facts, then the prompt. */
  renderPrompt(prompt, entry) {
    const lines = [
      '【任务链结束触发】',
      `- chainId: ${entry.chainId}`,
      `- 结束时间: ${entry.finishedAt}`,
      `- 原任务工作区: ${entry.cwd ?? ''}`,
      `- 原任务真源根目录（.relay）: ${entry.truthDir ?? ''}`,
      `- 插件目录: ${PLUGIN_ROOT}`,
      `- 复盘数据目录: ${this.home}`,
    ]
    if (typeof entry.resultFile === 'string') lines.push(`- 结果文件: ${entry.resultFile}`)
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
      return `${text}\n如果上面没有，任务内容如下：\n\n${this.renderPrompt(this.readPrompt(entry.level), entry)}`
    } catch {
      return text
    }
  }

  /**
   * Queue one finished chain under the duty. Called by the manual trigger (and tests); duplicate calls and chains
   * already handled are ignored.
   * @param {object} chain - done chain record.
   * @param {object} store - its store.
   * @param {string} [evidence] - completion evidence.
   * @param {'normal'|'deep'} [level] - which review tier to queue.
   * @returns {boolean} whether it was added to the queue.
   */
  enqueue(chain, store, evidence, level = 'normal') {
    if (this.unloaded) return false
    const chainId = chain?.chainId
    if (typeof chainId !== 'string' || chainId.length === 0) return false
    if (!this.ensureDuty()) return false
    return this.admit(chain, store, evidence, level) === 'queued'
  }

  /**
   * @private Queue one finished chain while this relayd holds the duty. A chain whose last attempt failed may be
   * queued again; the candidate state is adopted only once written.
   * @param {object} chain - done chain record.
   * @param {object} store - its store.
   * @param {string} [evidence] - completion evidence.
   * @param {'normal'|'deep'} [level] - which review tier to queue.
   * @returns {'queued'|'already'|'failed'}
   */
  admit(chain, store, evidence, level = 'normal') {
    const chainId = chain?.chainId
    if (typeof chainId !== 'string' || chainId.length === 0) return 'failed'
    const want = levelOf(level)
    const key = triggerKey(chainId, want)
    const state = this.state
    const prior = state.triggered[key]
    if (prior !== undefined && !mayRepeat(prior, chain, want)) return 'already'
    const pending = state.pending.find(entry => entry.chainId === chainId && levelOf(entry.level) === want)
    if (pending !== undefined) {
      // F09: a queued entry without evidence is enriched by a later enqueue that carries it; an entry that already
      // carries evidence is left as it is.
      if ((pending.evidence === null || pending.evidence === undefined) && typeof evidence === 'string' && evidence.length > 0) {
        const enriched = this.cloneState()
        const item = enriched.pending.find(entry => entry.chainId === chainId && levelOf(entry.level) === want)
        if (item === undefined) return 'already'
        item.evidence = evidence
        if (!this.commit(enriched)) return 'failed'
        void this.pump()
      }
      return 'already'
    }
    if ((state.active?.chainId === chainId && levelOf(state.active.level) === want)
      || state.overdue.some(entry => entry.chainId === chainId && levelOf(entry.level) === want)) return 'already'
    const now = new Date().toISOString()
    const next = this.cloneState()
    if (prior !== undefined) delete next.triggered[key]
    next.pending.push({
      chainId,
      level: want,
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
      // One file per run: what an earlier run left is never taken for this one's.
      ...(want === 'deep' ? {} : { resultFile: join(this.home, 'reports', `${want === 'walk' ? 'walk' : 'retro'}-${chainId}-${randomUUID().slice(0, 8)}.json`) }),
    })
    // F09: adopted only when written: a failed save keeps the in-memory state (and its triggered history) as it was.
    if (!this.commit(next)) return 'failed'
    void this.pump()
    return 'queued'
  }

  /** Launch the next pending trigger unless a follow-up session is active. */
  async pump() {
    if (this.unloaded || this.pumping) return
    if (!this.ensureDuty()) return
    if (this.state.active !== null) return
    const first = this.state.pending[0]
    if (first === undefined) return
    const chainId = first.chainId
    const level = levelOf(first.level)
    /** The pending entry of this run: one chain may queue both the normal and the deep tier at once. */
    const same = entry => entry.chainId === chainId && levelOf(entry.level) === level
    this.pumping = true
    const abort = new AbortController()
    this.abort = abort
    let next = false
    try {
      // DSH #8 Q2: before the session exists, so an unload meanwhile leaves none behind.
      if (level === 'walk' && typeof first.codeBefore !== 'string') {
        first.codeBefore = await codeFingerprintAsync(first.cwd, first.truthDir).catch(() => null)
        if (this.unloaded || !this.held()) return
      }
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
      const text = attempted ? this.renderContinue(first) : this.renderPrompt(this.readPrompt(level), first)
      let sessionId = prior
      let cwd
      // The deep tier reviews this plugin and only writes a report (DSH #7 Q7): without an explicit cwd it works in the
      // report directory, so the Host's file policy keeps it from the source. A prompt of the person's own may ask for
      // changes and works in the plugin's directory.
      const configuredCwd = String(this.engine.config.aftercareCwd ?? '').trim()
      const deepCwd = () => {
        if (String(this.engine.config.aftercareDeepPromptFile ?? '').trim() !== '') return PLUGIN_ROOT
        const reports = join(this.home, 'reports')
        mkdirSync(reports, { recursive: true })
        return reports
      }
      // DSH #8 Q2: the walk is of this chain's product, wherever the other tiers work.
      const placementCwd = (level === 'walk' ? first.cwd : configuredCwd || (level === 'deep' ? deepCwd() : first.cwd)) || undefined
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
            const item = kept.pending.find(same)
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
      const marked = delivering.pending.find(same)
      if (marked === undefined) return
      marked.sessionId = sessionId
      marked.requestId = requestId
      marked.deliveringAt = now
      if (level === 'walk') marked.codeBefore = first.codeBefore ?? null
      marked.prompting = false
      marked.placementPending = true
      if (!this.commit(delivering)) {
        // P47: the session was already created; keep it in the in-memory pending entry so the next retry records and
        // prompts this same session instead of creating a second orphan (the disk still has the old state until a save succeeds).
        const remembered = this.state.pending.find(same)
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
          placed = (await this.engine.placeSession?.(sessionId, placementCwd, {
            ownerSessionId: this.ownerSessionOf(first),
            homeCwd: first.cwd || placementCwd,
          })) !== false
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
      const modelFallback = level === 'walk' ? await this.engine.applyWalkModel?.(chainId, sessionId) : undefined
      if (this.unloaded || !this.held()) return
      // Persist "prompting" only after placement succeeded and before the prompt is sent. A crash before this point
      // leaves placementPending + prompting:false, so the next holder places the session and sends the full prompt.
      const ready = this.cloneState()
      const readyItem = ready.pending.find(same)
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
      const allowed = this.allowReports(sessionId, level)
      await controller.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      }, AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)]))
      // A session a restart left unloaded is live only now.
      if (!allowed) this.allowReports(sessionId, level)
      if (this.unloaded || !this.held()) return
      // The prompt went out: move the entry to triggered/active, adopted in memory only when the write succeeded.
      const done = this.cloneState()
      done.pending = done.pending.filter(item => !same(item))
      const triggeredAt = new Date().toISOString()
      done.triggered[triggerKey(chainId, level)] = { sessionId, requestId, triggeredAt, level }
      const ids = Object.keys(done.triggered)
      for (const old of ids.slice(0, Math.max(0, ids.length - TRIGGERED_KEPT))) delete done.triggered[old]
      done.active = { chainId, sessionId, startedAt: triggeredAt, requestId, level, ...(level === 'normal' && typeof first.resultFile === 'string' ? { resultFile: first.resultFile } : {}), ...(level === 'walk' ? { resultFile: first.resultFile, codeBefore: first.codeBefore ?? null, cwd: first.cwd, truthDir: first.truthDir } : {}) }
      if (!this.commit(done)) {
        // F09: the prompt went out but its outcome could not be written: the persisted "delivering" entry stays and
        // the retry asks the same session to continue (never the full prompt again).
        this.engine.warn(`could not record the aftercare trigger of ${chainId}; a follow-up question will confirm it`)
        this.scheduleRetry()
        return
      }
      this.sawRunning = false
      this.engine.noteAftercare?.(chainId, { sessionId, startedAt: this.state.active.startedAt, outcome: 'running', ...(modelFallback === undefined ? {} : { modelFallback }) }, true, level)
      this.armOverdue()
    } catch (error) {
      // F09: a disposed/lost-duty engine must not consume an attempt or overwrite the new holder's state with its
      // stale snapshot when a create/prompt it started is aborted by the unload.
      if (!this.unloaded && this.held()) next = this.failTrigger(chainId, error, level)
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
  failTrigger(chainId, error, level = 'normal') {
    if (this.unloaded || !this.held()) return false
    const want = levelOf(level)
    const same = entry => entry.chainId === chainId && levelOf(entry.level) === want
    const reason = error instanceof Error ? error.message : String(error)
    this.engine.warn(`could not trigger aftercare for ${chainId}: ${reason}`)
    const failed = this.cloneState()
    const item = failed.pending.find(same)
    if (item === undefined) return false
    item.attempts = (item.attempts ?? 0) + 1
    item.lastError = reason
    // The delivery attempt is over: the session stays recorded, so the next try only asks it to continue.
    item.requestId = null
    item.deliveringAt = null
    item.prompting = false
    failed.pending = failed.pending.filter(entry => !same(entry))
    if (item.attempts >= AFTERCARE_ATTEMPTS) {
      // L04: given up: the chain is not tried again, the person hears about it, and the next chain goes on now.
      failed.triggered[triggerKey(chainId, want)] = { sessionId: item.sessionId ?? null, failedAt: new Date().toISOString(), level: want }
      const ids = Object.keys(failed.triggered)
      for (const old of ids.slice(0, Math.max(0, ids.length - TRIGGERED_KEPT))) delete failed.triggered[old]
      if (!this.commit(failed)) {
        this.scheduleRetry()
        return false
      }
      this.engine.noteAftercare?.(chainId, { sessionId: item.sessionId ?? null, outcome: 'failed', attempts: item.attempts, reason: reason.slice(0, 300), endedAt: new Date().toISOString() }, true, want)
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
    next.overdue = [...next.overdue, { ...active, overdueAt, sawRunning: this.sawRunning, level: levelOf(active.level) }].slice(-OVERDUE_KEPT)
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
    this.engine.noteAftercare?.(active.chainId, { outcome: 'timeout', timeoutMs: this.timeoutMs, overdueAt }, false, active.level)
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
    const reason = event.data?.reason
    if (late !== undefined) this.finishOverdue(late, reason)
    if (this.state.active === null || session?.id !== this.state.active.sessionId) return
    this.finishActive(reason)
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
    // DSH #8 Q2: a walk whose session went is over: what it wrote is taken up, or its missing result is said.
    if (this.state.active?.sessionId === sessionId && this.state.active.level === 'walk') this.finishActive({ kind: 'disposed' })
    const late = this.state.overdue.find(entry => entry.sessionId === sessionId && entry.level === 'walk')
    if (late !== undefined) this.finishOverdue(late, { kind: 'disposed' })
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

  /**
   * @private DSH #8 Q2: what an ended run left. A walk's findings are kept on its chain before the run is let go; one
   * without a usable result may be started again.
   * @param {object} ended - the run.
   * @param {object} next - the state about to be written.
   * @param {{ kind: string }} [reason] - why it stopped.
   * @returns {object} its outcome, for the chain's record.
   */
  settle(ended, next, reason = undefined) {
    const endedAt = new Date().toISOString()
    const walk = ended.level === 'walk'
    // The deep tier leaves no result; nor does a retrospective an earlier version of the plugin started.
    if (!walk && typeof ended.resultFile !== 'string') return { outcome: 'done', endedAt }
    let issue
    try {
      issue = walk ? this.engine.collectWalk(ended) : this.engine.collectRetro(ended)
    } catch (error) {
      issue = `结果没能写进链记录：${error instanceof Error ? error.message : String(error)}`
    }
    // DSH #9 Q5: a retrospective without one (a prompt of the person's own says nothing of it) is over all the same.
    if (!walk) return { outcome: 'done', endedAt, ...(issue === undefined ? {} : { resultIssue: issue.slice(0, 300) }) }
    const cut = cutShort(reason)
    if (issue !== undefined || cut !== undefined) {
      const key = triggerKey(ended.chainId, 'walk')
      next.triggered[key] = { ...next.triggered[key], failedAt: endedAt }
    }
    if (issue !== undefined) return { outcome: 'no-result', reason: [cut, issue].filter(Boolean).join('，').slice(0, 300), endedAt }
    if (typeof ended.codeBefore === 'string') {
      void codeFingerprintAsync(ended.cwd, ended.truthDir)
        .then((now) => { if (typeof now === 'string' && now !== ended.codeBefore) this.engine.noteWalkMoved(ended.chainId, ended.resultFile) })
        .catch(error => this.engine.warn(`could not tell whether the code moved during the walk of ${ended.chainId}: ${error instanceof Error ? error.message : String(error)}`))
    }
    return cut === undefined ? { outcome: 'done', endedAt } : { outcome: 'cut', reason: cut, endedAt }
  }

  /** Clear the active slot and move on to the next queued chain. */
  finishActive(reason = undefined) {
    const ended = this.state.active
    if (ended === null || ended === undefined) return
    const next = this.cloneState()
    next.active = null
    const outcome = this.settle(ended, next, reason)
    if (!this.commit(next)) {
      this.engine.warn(`could not record the end of the aftercare run of ${ended.chainId}`)
      return
    }
    this.sawRunning = false
    this.stopOverdue()
    this.engine.noteAftercare?.(ended.chainId, outcome, false, levelOf(ended.level))
    // L01: its run is over: it leaves the sidebar, and the chain detail still opens it.
    void this.engine.archiveSession?.(ended.sessionId)
    void this.pump()
  }

  /**
   * P28: a follow-up that timed out ended after all: it is archived (the chain detail still lists it) and its timeout
   * to-do goes, since there is nothing left to look into. The follow-up holding the slot now is not touched.
   * @param {{ chainId: string, sessionId: string, overdueAt?: string }} entry - the overdue record.
   */
  finishOverdue(entry, reason = undefined) {
    const index = this.state.overdue.findIndex(item => item.chainId === entry.chainId && item.sessionId === entry.sessionId && item.overdueAt === entry.overdueAt)
    if (index < 0) return
    const next = this.cloneState()
    next.overdue = next.overdue.filter(item => !(item.chainId === entry.chainId && item.sessionId === entry.sessionId && item.overdueAt === entry.overdueAt))
    const outcome = this.settle(entry, next, reason)
    if (!this.commit(next)) {
      this.engine.warn(`could not record the end of the overdue aftercare session ${entry.sessionId}`)
      return
    }
    this.engine.noteAftercare?.(entry.chainId, outcome, false, levelOf(entry.level))
    void this.engine.archiveSession?.(entry.sessionId)
  }

  /**
   * On plugin start (only while this relayd holds the duty): take up manual requests left for the duty, then retry
   * whatever was pending. L04 (native-20): a run still active then was cut off by the Host stopping (its turn end
   * would have cleared the slot), so the session is told to go on; when that cannot be sent, the slot is freed and the
   * person gets a to-do. F09: the resume prompt's requestId/time are persisted first, and its outcome is adopted only
   * after the write succeeded.
   */
  async resume() {
    if (this.unloaded) return
    if (!this.ensureDuty()) return
    // A manual trigger received by another relayd waits for the duty holder in the requests directory.
    this.processRequests()
    // P28: a timed-out session still running after the restart will report only its idle: count it as seen running.
    for (const entry of this.state.overdue) {
      if (this.engine.ctx.get('agents')?.get?.(entry.sessionId)?.status === 'running') entry.sawRunning = true
      // DSH #8 Q2: a walk the restart stopped ends here: what it wrote is taken up.
      else if (entry.level === 'walk') this.finishOverdue(entry, { kind: 'restart' })
    }
    const active = this.state.active
    if (active !== null) {
      const live = this.engine.ctx.get('agents')?.get?.(active.sessionId)
      this.allowReports(active.sessionId, active.level)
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
          if (live === undefined) this.allowReports(active.sessionId, active.level)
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
          this.engine.noteAftercare?.(active.chainId, { outcome: 'running', resumedAt }, false, levelOf(active.level))
          this.armOverdue()
        } catch (error) {
          const reason = (error instanceof Error ? error.message : String(error)).slice(0, 300)
          this.engine.warn(`could not resume the aftercare session ${active.sessionId}: ${reason}`)
          if (this.unloaded || !this.held()) return
          const failed = this.cloneState()
          if (failed.active?.sessionId !== active.sessionId) return
          failed.active = null
          // DSH #8 Q2: nobody waits for this walk's result any more, so it may be started again.
          if (active.level === 'walk') failed.triggered[triggerKey(active.chainId, 'walk')] = { ...failed.triggered[triggerKey(active.chainId, 'walk')], failedAt: new Date().toISOString() }
          if (!this.commit(failed)) {
            this.scheduleRetry(() => this.resume())
            return
          }
          this.engine.noteAftercare?.(active.chainId, { outcome: 'interrupted', reason, endedAt: new Date().toISOString() }, false, levelOf(active.level))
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
