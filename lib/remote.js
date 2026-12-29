/**
 * Host Remote namespace `relay`.
 *
 * The profile cannot import the Typert protocol package, so the binding and
 * the method marker are written by hand. The Gateway's source fallback reads
 * parameter names from the method signature, which is why every method here
 * takes plain identifiers and never a destructured object.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { RELAY_CODES, RelayError } from './chain-store.js'
import { relayHome } from './home.js'
import { hostLimitIssue, resolveConfig, rowToWrite } from './config.js'
import { CREDENTIAL_KEYS, credentialsOf, storeCredentials } from './secrets.js'
import { unpricedCapIssue } from './pricing.js'
import { applyPluginUpdate, checkPluginUpdate } from './update.js'
import { inboxScan } from './inbox.js'
import { actOnCard } from './feishu-actions.js'
import { buttonsOf } from './feishu.js'
import { answerHeadQuestion } from './head-questions.js'
import { noticeCommandWarning } from './notify.js'
import { diskSeen, rulingSeen } from './engine.js'

/**
 * Append one host-level audit record for an action that belongs to no chain.
 * Failure is advisory: an audit gap must not block the action itself.
 * @param {{ kind: string, actor?: string, detail?: object }} event - what happened.
 */
function appendHostAudit(event, home = relayHome()) {
  const file = join(home, 'audit.jsonl')
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
  } catch {
    /* the caller already succeeded; the log is best-effort */
  }
}

/** Descriptor key the Gateway reads from the service prototype. */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/** Methods served through `/api/rpc` (`relay/<method>`); the panel calls them. */
/** GitHub #75: settings that are or may carry credentials (GitHub #36: a webhook URL carries a token; a notify command often does too): read back as SECRET_SET, never as their value. They match lib/secrets.js CREDENTIAL_KEYS, so they are kept in the credential service when the Host has one. */
export const SECRET_KEYS = ['feishuAppSecret', 'notifyWebhook', 'notifyCommand']
export const SECRET_SET = '(set)'
const masked = config => Object.fromEntries(Object.entries(config).map(([key, value]) => [key, SECRET_KEYS.includes(key) && typeof value === 'string' && value !== '' ? SECRET_SET : value]))

export const METHODS = [
  'listChains', 'listDeleted', 'chainDetail', 'chainAudit', 'chainDoc', 'sessionView', 'setPaused', 'handoffNow', 'launchCluster', 'mergeGroup', 'groupCandidate', 'relaunchGroup', 'previewCluster', 'finishChain', 'deleteChain', 'restoreChain', 'purgeChain', 'acceptCoverage', 'acceptCoverageMany', 'raiseHandoffLimit', 'clearBlocker', 'answerBlocker', 'reclaimWorker', 'continueWorker', 'changeQueue', 'recall', 'getConfig', 'saveConfig',
  'resolveTamper', 'confirmSources', 'confirmNoBaseline', 'approveCommands', 'decideVerifyProposal', 'decideVerifyProposals', 'approveVerifyProposals', 'decideSourceRelease', 'sayToSession', 'decideReviewDispute', 'decideRulings', 'reportProblem', 'decideProjectDefaults', 'decideOriginGaps', 'setVerify', 'waiveVerifyFull', 'setStandingRulings', 'acceptChain', 'rejectChain', 'restartReview', 'checkUpdate', 'applyUpdate', 'dismissWriteFault', 'dismissReviewModelFault', 'listModels', 'dismissAftercare', 'triggerAftercare', 'decideWalkFinding', 'decideLesson',
  'inboxAct', 'openHead', 'resumeGoal', 'retryReview', 'raiseBudget', 'answerPlanning', 'answerQuestion', 'feishuTest',
]

/** GitHub #124 5.4: a blocker as the pane shows it (hooks/logic.ts blockerSeen). */
export const blockerSeen = blocker => JSON.stringify([blocker?.kind ?? null, blocker?.action ?? null, blocker?.options ?? null, blocker?.userWords ?? null])

/** Relay Remote over the engine. */
export class RelayRemote {
  /**
   * @param {import('./engine.js').RelayEngine} engine - relay engine.
   * @param {{ home?: string, defaults?: object }} [options] - where host-level audit goes (default: the relay home), and
   *   the values a saved config gets for the fields it leaves out, before the shared defaults.
   */
  constructor(engine, options = {}) {
    this.configRevision = randomUUID()
    this.engine = engine
    this.home = options.home
    this.defaults = options.defaults ?? {}
    /** L17: the Feishu sidecar's test card (feishu/index.js sets it while it is mounted). */
    this.feishuTester = null
  }

  /**
   * L17: the settings page's 「发送测试卡片」, sent by the Feishu sidecar.
   * @returns {Promise<{ ok: boolean, message: string }>} whether the card went out, or why not.
   */
  async feishuTest() {
    if (typeof this.feishuTester !== 'function') return { ok: false, message: '飞书侧挂没有加载：确认 profile 里 longtask-relay-feishu 这一行已启用，再按一次' }
    return this.feishuTester()
  }

  /**
   * Every live chain this Host knows about.
   * @param {string} [since] - M47: the revision of the panel's last answer; unchanged, only `{ unchanged, revision }` returns.
   */
  listChains(since) {
    // One chain-record read per chain for the whole poll: status(), capacity and the host inbox share it.
    const read = () => {
      const chains = this.engine.status()
      // H18: the to-dos the panel and its badge show are the ones Feishu and the webhook tell (lib/inbox.js inboxScan).
      // Each carries the buttons Feishu shows for it, which the panel's generic card offers too (pressed through inboxAct).
      const capacity = this.engine.capacityUsage?.() ?? null
      return revisioned({ chains, capacity, inbox: inboxScan(this.engine, { chains }).map(item => ({ ...item, buttons: buttonsOf(item) ?? [] })), machine: this.engine.machineView() }, since)
    }
    return typeof this.engine.withSharedChainReads === 'function' ? this.engine.withSharedChainReads(read) : read()
  }

  /**
   * H18: press a button of a to-do the panel shows: the item is looked up again, so a press acts on what is there now.
   * @param {string} key - the item's key.
   * @param {string} act - the button.
   * @param {string} [reason] - the text written beside it.
   * @returns {Promise<{ text: string }>} what was done.
   */
  async inboxAct(key, act, reason) {
    const item = inboxScan(this.engine).find(entry => entry.key === key)
    if (item === undefined) throw new RelayError('invalid', '这条待办已经处理过或不再等你，刷新后再看')
    return { text: await actOnCard(this, item, String(act ?? ''), { reason: typeof reason === 'string' ? reason : '', by: 'pane' }) }
  }

  /**
   * H18: load a head the Host does not have loaded (after a restart), so the chain goes on.
   * @param {string} chainId - chain identity.
   * @returns {Promise<object>} the session loaded.
   */
  async openHead(chainId) {
    const { chain } = this.engine.findChain(chainId)
    const sessionId = chain.currentSessionId
    if (this.engine.ctx.get('agents')?.get(sessionId) !== undefined) return { chainId, sessionId, loaded: true, already: true }
    const controller = this.engine.ctx.get('sessionController')
    if (typeof controller?.resolveAgent !== 'function') throw new RelayError('invalid', '这个宿主不能在后台打开会话；在 DSH 里打开链头会话')
    const found = await controller.resolveAgent(sessionId)
    if (found?.error !== undefined) throw new RelayError('invalid', `链头会话 ${sessionId} 打不开：${found.error?.message ?? String(found.error)}`)
    this.engine.statusCache = null
    return { chainId, sessionId, loaded: true }
  }

  /**
   * H18, M33: start a stopped goal again (its rounds raised first when they are used up); a head's blocker that only
   * followed the blocked goal goes with it.
   * @param {string} chainId - chain identity.
   * @param {string} sessionId - the head or a worker.
   * @returns {Promise<object>} the goal as it is now.
   */
  async resumeGoal(chainId, sessionId) {
    const { chain, store } = this.engine.findChain(chainId)
    const target = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : chain.currentSessionId
    const entry = chain.sessions.find(session => session.sessionId === target)
    if (entry === undefined || entry.retiredAt != null) throw new RelayError('invalid', `${target} 不是这条链在用的会话`)
    let agent = this.engine.ctx.get('agents')?.get(target)
    if (agent === undefined) {
      const found = await this.engine.ctx.get('sessionController')?.resolveAgent?.(target)
      if (found?.agent === undefined) throw new RelayError('invalid', `会话 ${target} 打不开：${found?.error?.message ?? '宿主没有加载它'}`)
      agent = found.agent
    }
    const goals = this.engine.ctx.get('goals')
    let view = goals?.get?.(agent)
    if (view == null) throw new RelayError('invalid', `会话 ${target} 没有目标可恢复`)
    if (view.phase === 'active' && view.activation === 'armed') throw new RelayError('invalid', '目标已经在跑，不用恢复')
    if (Number(view.roundsStarted ?? 0) >= Number(view.maxGoalRounds ?? Infinity)) {
      view = goals.edit(agent, { id: view.id, revision: view.revision }, { maxGoalRounds: Number(view.roundsStarted) + Math.max(10, Number(view.maxGoalRounds) || 0) })
    }
    view = goals.resume(agent, { id: view.id, revision: view.revision })
    if (target === chain.currentSessionId && typeof chain.blocker?.action === 'string' && chain.blocker.action.startsWith('goal blocked:')) {
      this.engine.syncGoalBlocker(chain, store, agent)
      const after = store.readChain(chainId)
      if (after?.status === 'paused' && (after.pausedBy === 'blocker' || after.pausedBy === 'blocked') && after.blocker == null) this.engine.setPaused({ chainId, paused: false })
    }
    this.engine.record(store, chainId, { kind: 'goal.resumed', actor: 'human', detail: { sessionId: target, maxGoalRounds: view?.maxGoalRounds ?? null } })
    this.engine.statusCache = null
    return { chainId, sessionId: target, phase: view?.phase ?? null, maxGoalRounds: view?.maxGoalRounds ?? null }
  }

  /**
   * H18, M35: try again the independent review that could not open (the mapping review, one feature's, or the final one).
   * @param {string} chainId - chain identity.
   * @param {string} what - the review as its fault names it (`the mapping review`, `the review of F3`).
   * @returns {Promise<object>} the outcome.
   */
  async retryReview(chainId, what) {
    const { chain } = this.engine.findChain(chainId)
    const feature = /^the review of (\S+)$/.exec(String(what ?? ''))?.[1]
    // P3: say "reopened" only when a review was really started; otherwise why not, and the fault stays.
    if (what === 'the mapping review') {
      const state = this.engine.maybeStartMappingReview(chain.chainId)
      if (state?.status !== 'running' || !this.engine.mappingRuns.has(chain.chainId)) {
        throw new RelayError(RELAY_CODES.invalid, chain.sources == null ? '这条链没有来源基线，没有映射评审可重开' : `映射评审现在开不了（${state?.status ?? '清单还不能评审'}）：清单写好、基线确认后会自己开`)
      }
    } else if (feature !== undefined) {
      const config = this.engine.config
      if (!config.featureReview || !config.independentReview) throw new RelayError(RELAY_CODES.invalid, '功能评审已在设置里关掉，没有评审可重开；打开 featureReview 后再按')
      if (!['active', 'paused'].includes(chain.status)) throw new RelayError(RELAY_CODES.invalid, `链现在是 ${chain.status}，功能评审只在执行中重开`)
      const listed = (this.engine.findChain(chain.chainId).store.readFeatures(chain.chainId)?.features ?? []).find(entry => entry.id === feature)
      if (listed === undefined) throw new RelayError(RELAY_CODES.notFound, `功能 ${feature} 已不在清单里，没有评审可重开`)
      if (listed.passes !== true) throw new RelayError(RELAY_CODES.invalid, `功能 ${feature} 还没通过，通过后才评审`)
      // P31: retrying a feature review keeps the workspace it was passed from, as recorded on the owed entry or the
      // previous reviewer session, instead of falling back to the worktree group's directory.
      const owedPassedIn = chain.reviewsOwedPassedIn?.[feature]
      const priorPassedIn = [...(chain.sessions ?? [])].reverse().find(session => session.featureReview === feature && typeof session.reviewPassedIn === 'string')?.reviewPassedIn
      const passedIn = typeof owedPassedIn === 'string' ? owedPassedIn : priorPassedIn
      void this.engine.queueFeatureReview(chain.chainId, feature, typeof passedIn === 'string' ? { passedIn } : {})
    } else {
      return await this.engine.restartReview({ chainId: chain.chainId })
    }
    // Started: the fault's to-do goes; a review that cannot open again raises a new one.
    const { store } = this.engine.findChain(chain.chainId)
    store.update(chain.chainId, (record) => { record.reviewFault = null })
    this.engine.statusCache = null
    return { chainId: chain.chainId, retried: what }
  }

  /**
   * H18: raise a chain budget cap a planning or reviewing chain reached (the setting is shared by every chain).
   * @param {'maxChainCostCny'|'maxChainTokens'} field - the cap.
   * @param {number} to - its new value.
   * P38: a chain no longer over any cap gets its budget blocker cleared and goes on (a review the cap stopped starts again).
   * @returns {Promise<object>} the saved configuration, and `resumed`: the chains that went on.
   */
  async raiseBudget(field, to) {
    if (field !== 'maxChainCostCny' && field !== 'maxChainTokens') throw new RelayError('invalid', 'field must be maxChainCostCny or maxChainTokens')
    if (!(Number(to) > Number(this.engine.config[field] ?? 0))) throw new RelayError('invalid', `新上限要大于现在的 ${this.engine.config[field]}`)
    const saved = await this.saveConfig({ ...this.engine.config, [field]: Number(to) })
    // The Host's volatile update writes the same value later; the chains below are judged on it now.
    this.engine.config[field] = Number(to)
    this.engine.statusCache = null
    const resumed = []
    this.engine.ensureStores()
    for (const [, store] of this.engine.stores) {
      let ids = []
      try {
        ids = store.listChainIds()
      } catch {
        continue
      }
      for (const chainId of ids) {
        const chain = store.readChain(chainId)
        if (chain?.blocker?.budget !== true || this.engine.budgetReached(chain) !== undefined) continue
        try {
          if (chain.status === 'paused' && chain.pausedBy === 'review-failed') await this.engine.restartReview({ chainId })
          else this.engine.clearBlocker({ chainId, workers: false, note: `预算上限 ${field} 已调高到 ${to}` })
          resumed.push(chainId)
        } catch (error) {
          this.engine.warn(`raised ${field} but could not let chain ${chainId} go on: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    return { ...saved, resumed }
  }

  /**
   * H18: answer the blocked note a planning head left (planning has no pause, so nothing else clears it).
   * @param {string} chainId - chain identity.
   * @param {string} [note] - the answer, told to the head; empty clears the note only.
   * @returns {object} whether the head was told.
   */
  answerPlanning(chainId, note) {
    const { chain, store } = this.engine.findChain(chainId)
    if (chain.status !== 'planning') throw new RelayError('invalid', `chain ${chain.chainId} is ${chain.status}, not planning`)
    const said = typeof note === 'string' ? note.trim().slice(0, 4000) : ''
    if (typeof chain.planningNote !== 'string' || chain.planningNote.length === 0) throw new RelayError('invalid', '规划中的链头没有留下卡住的说明（这条待办已经处理过）')
    // P2: only the note it answers goes; a lastError written since (a failed handoff) stays.
    store.update(chain.chainId, (record) => { if (record.status === 'planning') { if (record.lastError === record.planningNote) record.lastError = null; record.planningNote = null } })
    let told = false
    if (said !== '') {
      const text = `<relay_blocker_cleared>\nA human answered the blocked note you left (${String(chain.planningNote).slice(0, 300)}): ${said}\nGo on accordingly.\n</relay_blocker_cleared>`
      told = this.engine.notifySession(chain.currentSessionId, text) === true
      if (!told) this.engine.keepUntold(store, chain.chainId, 'head', text)
    }
    this.engine.record(store, chain.chainId, { kind: 'blocker.cleared', actor: 'human', detail: { kind: 'planning-note', action: chain.planningNote, ...(said === '' ? {} : { note: said }) } })
    this.engine.statusCache = null
    return { chainId: chain.chainId, told }
  }

  /** Chains moved to their workspace's trash that can still be restored. */
  listDeleted() {
    return { chains: this.engine.listDeleted() }
  }

  /**
   * Full detail of one chain.
   * @param {string} chainId - chain identity.
   * @param {string} [since] - M47: the revision of the panel's last answer; unchanged, only `{ unchanged, revision }` returns.
   * @returns {object} detail.
   */
  chainDetail(chainId, since) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    // H15: shown here, refused on action, when another DSH on this computer drives the chain.
    const holder = this.engine.claims?.holderElsewhere(chainId)
    return revisioned({ ...this.engine.detail(chainId), scopedBlockerClear: true, drivenElsewhere: holder === undefined ? null : { pid: holder.pid } }, since)
  }

  /**
   * One session's place in its chain: parent, children, and owned features.
   * @param {string} sessionId - session to describe.
   * @param {string} [since] - M47: the revision of the panel's last answer; unchanged, only `{ unchanged, revision }` returns.
   * @returns {object} view; `{ chain: null }` when the session is not in a chain.
   */
  sessionView(sessionId, since) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new RelayError('invalid', 'sessionId is required')
    }
    return revisioned(this.engine.sessionView(sessionId) ?? { chain: null }, since)
  }

  /**
   * Newest audit records for one chain.
   * @param {string} chainId - chain identity.
   * @param {number} limit - newest records to return.
   * @returns {Array<object>} records.
   */
  chainAudit(chainId, limit) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    const take = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : 100
    return this.engine.audit(chainId, take)
  }

  /**
   * One truth-source document of a chain.
   * @param {string} chainId - chain identity.
   * @param {string} name - handoff, progress, history, decisions, or traps.
   * @returns {object} document text.
   */
  chainDoc(chainId, name) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.doc(chainId, name)
  }

  /**
   * Pause or resume automatic handoff.
   * @param {string} chainId - chain identity.
   * @param {boolean} paused - true pauses the chain.
   * @returns {object} new status.
   */
  setPaused(chainId, paused) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof paused !== 'boolean') throw new RelayError('invalid', 'paused must be a boolean')
    return this.engine.setPaused({ chainId, paused })
  }

  /**
   * Hand the chain to a fresh session now.
   * @param {string} chainId - chain identity.
   * @returns {Promise<object>} handoff result.
   */
  async handoffNow(chainId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    const result = await this.engine.handoffNow({ chainId })
    if (result?.ok === false) throw new RelayError('invalid', result.message ?? 'the handoff is not ready')
    return result
  }

  /**
   * Open the sessions of a planning chain's launch plan, as the human confirmed or edited it.
   * @param {string} chainId - chain identity.
   * @param {Array<object>} groups - the plan as edited in the panel; the stored plan is used when absent.
   * @param {string} [seen] - GitHub #82 H8: the stored plan's groups as the panel showed them (their features, as JSON).
   * @returns {Promise<object>} what happened to each group.
   */
  async launchCluster(chainId, groups, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.launchCluster({ chainId, ...(Array.isArray(groups) ? { groups } : {}), seen })
  }

  /**
   * Merge a worktree group's branch into the workspace once its features pass; a conflict becomes a blocker.
   * @param {string} chainId - chain identity.
   * @param {string} groupId - group id such as G1.
   * @returns {Promise<object>} merge outcome.
   */
  async mergeGroup(chainId, groupId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof groupId !== 'string' || groupId.length === 0) {
      throw new RelayError('invalid', 'groupId is required')
    }
    return this.engine.mergeGroup({ chainId, groupId })
  }

  /**
   * Preview or commit a paused worktree group's declared files as a host
   * candidate commit; repeating the same digest returns the saved receipt.
   * @param {string} chainId - chain identity.
   * @param {string} groupId - group id such as G1.
   * @param {string} [expected] - digest returned by the preview.
   * @returns {Promise<object>} candidate manifest and receipt.
   */
  async groupCandidate(chainId, groupId, expected) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof groupId !== 'string' || groupId.length === 0) {
      throw new RelayError('invalid', 'groupId is required')
    }
    return this.engine.groupCandidate(chainId, groupId, expected)
  }

  /**
   * GitHub #86: reopen a launch group that did not open; it waits and is tried again.
   * @param {string} chainId - chain identity.
   * @param {string} groupId - group id such as G2.
   * @returns {Promise<object>} the group's result after the try.
   */
  async relaunchGroup(chainId, groupId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof groupId !== 'string' || groupId.length === 0) {
      throw new RelayError('invalid', 'groupId is required')
    }
    return this.engine.relaunchGroup({ chainId, groupId })
  }

  /**
   * What a launch plan would run into, checked with the rules a launch applies; writes nothing.
   * @param {string} chainId - chain identity.
   * @param {Array<object>} groups - the plan as edited in the panel; the stored plan is used when absent.
   * @returns {object} `{ refusal, conflicts, waiting, blocker }`.
   */
  previewCluster(chainId, groups) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.previewCluster({ chainId, ...(Array.isArray(groups) ? { groups } : {}) })
  }

  /**
   * Finish a chain after checking its features: re-run every verify command, then review.
   * @param {string} chainId - chain identity.
   * @param {string} evidence - how the objective was verified.
   * GitHub #25: a final run outlasts the panel's request (35 minutes on a real chain, the request gives up at 10): when
   * it has not settled after 60 s the answer is that it goes on, and the chain's status and finishProgress show the rest.
   * @returns {Promise<object>} finish result, or `{ ok: true, status: 'finishing', progress }` while it still runs.
   */
  async finishChain(chainId, evidence) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof evidence !== 'string' || evidence.trim().length === 0) {
      throw new RelayError('invalid', 'evidence is required')
    }
    const settled = this.engine.finishVerified({ chainId, evidence }).then(result => ({ result }), error => ({ error }))
    let timer
    const first = await Promise.race([settled, new Promise((resolve) => { timer = setTimeout(resolve, this.engine.config.finishReplyMs ?? 60_000, null) })])
    clearTimeout(timer)
    if (first !== null) {
      if (first.error !== undefined) throw first.error
      return first.result
    }
    void settled.then(({ error }) => {
      if (error !== undefined) this.engine.warn(`finish of ${chainId} from the panel failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return { ok: true, chainId, status: 'finishing', progress: this.engine.finishProgress.get(chainId) ?? null }
  }

  /**
   * A human's decision on a tampered truth source.
   * @param {string} chainId - chain identity.
   * @param {string} action - `restore` puts the sealed files back; `adopt` accepts the files on disk.
   * @param {string} [reason] - why the changed files are accepted; required for adopt.
   * @param {Object<string, string|null>} [seen] - M44: each changed file's `diskSha256` as the pane showed it.
   * @returns {object} the decision.
   */
  resolveTamper(chainId, action, reason, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (action !== 'restore' && action !== 'adopt') {
      throw new RelayError('invalid', 'action must be restore or adopt')
    }
    if (reason !== undefined && reason !== null && typeof reason !== 'string') {
      throw new RelayError('invalid', 'reason must be a string')
    }
    // M44: what is adopted is the files the human looked at (tamperDetail diskSha256 per file); a file changed again
    // since, or one more file changed, is refused and the pane shows the files as they are now.
    if (action === 'adopt' && seen !== undefined && seen !== null) {
      if (typeof seen !== 'object' || Array.isArray(seen)) throw new RelayError('invalid', 'seen must map each file to the diskSha256 shown')
      const { chain, store } = this.engine.findChain(chainId)
      const files = this.engine.guard.tamperDetail(chain.chainId, store)?.files ?? []
      const moved = files.filter(file => seen[file.file] !== diskSeen(file.disk)).map(file => file.file)
      if (moved.length > 0) throw new RelayError('invalid', `${moved.join('、')} 在你看过之后又被改过，这次没有采纳；看过现在的改动再决定`)
    }
    return this.engine.resolveTamper({ chainId, action, reason: reason ?? undefined })
  }

  /**
   * Approve verify commands so the plugin may run them.
   * @param {string} chainId - chain identity.
   * @param {string[]} commands - exact command lines.
   * @returns {object} the approved commands.
   */
  approveCommands(chainId, commands, refs, trust) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.approveCommands({ chainId, commands, refs, trust })
  }

  /**
   * K38: a human sets a feature's verify command, or the chain's verifyFull (featureId '@full').
   * @param {string} chainId - chain identity.
   * @param {string} featureId - feature, or '@full'.
   * @param {string} command - the new command line.
   * @returns {object} the change.
   */
  setVerify(chainId, featureId, command) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.setVerify({ chainId, featureId, command })
  }

  /**
   * K45: a human waives a failing verifyFull for the chain's next finish, with a reason.
   * @param {string} chainId - chain identity.
   * @param {string} reason - why.
   * @returns {object} the waiver.
   */
  waiveVerifyFull(chainId, reason) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.waiveVerifyFull({ chainId, reason })
  }

  /**
   * OPT9: a human sets (or, with empty text, clears) a chain's standing rulings.
   * @param {string} chainId - chain identity.
   * @param {string} text - the rulings.
   * @returns {object} what is stored.
   */
  setStandingRulings(chainId, text, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.setStandingRulings({ chainId, text, seen })
  }

  /**
   * GitHub #51: a human approves or turns down taking a source off a feature.
   * @param {string} chainId - chain.
   * @param {string} key - `feature:id`.
   * @param {boolean} approve - the decision.
   * @returns {object} the result.
   */
  decideSourceRelease(chainId, key, approve) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.decideSourceRelease({ chainId, key, approve })
  }

  /**
   * K33: approve or turn down a verify command a session proposed.
   * @param {string} chainId - chain identity.
   * @param {string} featureId - feature.
   * @param {boolean} approve - the decision.
   * @returns {object} the decision.
   */
  decideVerifyProposal(chainId, featureId, approve, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.decideVerifyProposal({ chainId, featureId, approve, seen })
  }

  /**
   * Batch: approve or turn down several pending verify proposals in one click.
   * @param {string} chainId - chain identity.
   * @param {Array<{ featureId: string, command?: string }>} items - proposals as shown.
   * @param {boolean} approve - the decision.
   * @returns {object} the decisions.
   */
  decideVerifyProposals(chainId, items, approve) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.decideVerifyProposals({ chainId, items, approve })
  }

  /**
   * 0.2.143 (codex-relay #8): approve every proposed verify command the panel or the card listed, in one press. One that changed
   * since it was shown, or is gone, refuses them all: the human looks again at a list that is true.
   * @param {string} chainId - chain identity.
   * @param {Array<{ id: string, seen: string }>} items - each proposal's feature (or slot) and the command shown.
   * @returns {{ chainId: string, approved: Array<string> }} the approved ones.
   */
  approveVerifyProposals(chainId, items) {
    if (typeof chainId !== 'string' || chainId.length === 0) throw new RelayError('invalid', 'chainId is required')
    if (!Array.isArray(items) || items.length === 0 || items.some(item => typeof item?.id !== 'string' || typeof item.seen !== 'string')) throw new RelayError('invalid', 'items must list { id, seen }')
    const { chain, store } = this.engine.findChain(chainId)
    if (chain.status === 'reviewing' || chain.status === 'awaiting_acceptance' || chain.status === 'done') {
      throw new RelayError('chain_under_review', `chain ${chain.chainId} is ${chain.status}; verify commands are settled before the review starts`)
    }
    const ids = new Set()
    for (const item of items) {
      if (ids.has(item.id)) throw new RelayError('invalid', `duplicate verify proposal ${item.id}`)
      ids.add(item.id)
    }
    const open = chain.verifyProposals ?? {}
    const stale = items.filter(item => open[item.id]?.command !== item.seen).map(item => item.id)
    if (stale.length > 0) throw new RelayError('invalid', `the proposed commands of ${stale.join(', ')} changed since they were shown; nothing was approved, look again before deciding`)
    const document = store.readFeatures(chainId)
    const root = new Set(['@status', '@fast', '@full', '@remote'])
    const missing = items.filter(item => !root.has(item.id) && !(document?.features ?? []).some(feature => feature.id === item.id)).map(item => item.id)
    if (missing.length > 0) throw new RelayError(RELAY_CODES.notFound, `no feature ${missing.join(', ')} in this chain; nothing was approved`)
    for (const item of items) this.engine.decideVerifyProposal({ chainId, featureId: item.id, approve: true, seen: item.seen })
    return { chainId, approved: items.map(item => item.id) }
  }

  /**
   * Confirm a delivered chain done.
   * @param {string} chainId - chain identity.
   * @returns {object} the new status.
   */
  acceptChain(chainId, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.acceptChain({ chainId, seen })
  }

  /**
   * Send a delivered chain back to work.
   * @param {string} chainId - chain identity.
   * @param {string} reason - what is wrong with the delivery.
   * @returns {object} the new status.
   */
  rejectChain(chainId, reason) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.rejectChain({ chainId, reason })
  }

  /**
   * Open a new review session after the last one failed or got stuck.
   * @param {string} chainId - chain identity.
   * @returns {Promise<object>} the review start outcome.
   */
  restartReview(chainId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.restartReview({ chainId })
  }

  /**
   * Move a stopped chain to its workspace's trash.
   * @param {string} chainId - chain identity.
   * @returns {object} deletion result.
   */
  deleteChain(chainId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.deleteChain(chainId)
  }

  /**
   * Restore one deleted chain; it comes back stopped.
   * @param {string} chainId - chain identity.
   * @returns {object} restored facts.
   */
  restoreChain(chainId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.restoreChain(chainId)
  }

  /**
   * Permanently remove one deleted chain.
   * @param {string} chainId - chain identity.
   * @returns {object} purge result.
   */
  purgeChain(chainId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.purgeChain(chainId)
  }

  /**
   * Accept or revoke a human's acceptance of reduced coverage for one feature.
   * @param {string} chainId - chain identity.
   * @param {string} featureId - feature identity.
   * @param {boolean} accepted - true accepts, false revokes.
   * @returns {object} the updated progress.
   */
  acceptCoverage(chainId, featureId, accepted) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof featureId !== 'string' || featureId.length === 0) {
      throw new RelayError('invalid', 'featureId is required')
    }
    if (typeof accepted !== 'boolean') {
      throw new RelayError('invalid', 'accepted must be a boolean')
    }
    return this.engine.acceptCoverage({ chainId, featureId, accepted })
  }

  /**
   * Accept reduced coverage for every passing feature that still lacks a
   * human signature, or only the named subset.
   * @param {string} chainId - chain identity.
   * @param {string[]} [featureIds] - optional subset; omit for every pending feature.
   * @returns {object} accepted count and progress.
   */
  acceptCoverageMany(chainId, featureIds) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.acceptCoverageMany({ chainId, featureIds })
  }

  /**
   * SB3/SB5: a human confirms the chain's source baseline (and its "not in this chain" list) as it stands.
   * @param {string} chainId - chain identity.
   * @returns {object} what was confirmed.
   */
  confirmSources(chainId, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.confirmSources({ chainId, seen })
  }

  /**
   * A human confirms that a chain naming design documents goes without a source baseline.
   * @param {string} chainId - chain identity.
   * @returns {object} the confirmed status.
   */
  confirmNoBaseline(chainId, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.confirmNoBaseline({ chainId, seen })
  }

  /**
   * A human saw the writes of a chain that failed and were only logged: the notice goes.
   * @param {string} chainId - chain identity.
   * @returns {{ ok: true, dismissed: boolean }}
   */
  dismissWriteFault(chainId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.dismissWriteFault({ chainId })
  }

  /**
   * DSH #8 Q1: a person saw that the model chosen for reviews could not be used: the notice goes.
   * @param {string} chainId - chain identity.
   * @returns {{ ok: true, dismissed: boolean }}
   */
  dismissReviewModelFault(chainId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.dismissReviewModelFault({ chainId })
  }

  /**
   * DSH #8 Q1: the models the Host offers, for the settings page to suggest. A provider that cannot list its own is
   * left out: any `provider/model` may still be typed.
   * @returns {Promise<{ models: Array<{ value: string, name: string }> }>}
   */
  async listModels() {
    const llm = this.engine.ctx.get('llm')
    if (typeof llm?.listProviders !== 'function' || typeof llm.listModels !== 'function') return { models: [] }
    const lists = await Promise.allSettled(llm.listProviders().map(async provider => (await llm.listModels(provider.id)).map(model => ({ value: `${provider.id}/${model.id}`, name: model.name ?? model.id }))))
    return { models: lists.flatMap(list => list.status === 'fulfilled' ? list.value : []) }
  }

  /**
   * L04: a person saw that a finished chain's follow-up timed out, failed or was cut off: the to-do goes.
   * @param {string} chainId - chain identity.
   * @param {'normal'|'deep'} [level] - which tier's to-do.
   * @returns {{ ok: true, dismissed: boolean }}
   */
  dismissAftercare(chainId, level) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.dismissAftercare({ chainId, level })
  }

  /**
   * Manually trigger the follow-up review of a finished chain from the panel.
   * @param {string} chainId - chain identity.
   * @param {'normal'|'deep'|'walk'} [level] - normal retrospective, deep code review, or the walk of the delivery.
   * @returns {{ ok: true, chainId: string, level: 'normal'|'deep', queued: true, deferred: boolean }}
   */
  triggerAftercare(chainId, level) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.triggerAftercare({ chainId, level })
  }

  /**
   * DSH #8 Q2: a person decides one finding of the walk through the delivery.
   * @param {string} chainId - chain identity.
   * @param {string} id - the finding, W1, W2, ...
   * @param {boolean} defect - registered as a defect, or not a problem.
   * @param {string} at - the walk it was shown from.
   * @returns {{ ok: true, chainId: string, id: string, defect?: string }}
   */
  decideWalkFinding(chainId, id, defect, at) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof defect !== 'boolean') throw new RelayError('invalid', 'defect must be true or false')
    return this.engine.decideWalkFinding({ chainId, id, defect, at, by: 'pane' })
  }

  /**
   * DSH #9 Q5: a person decides one lesson of the retrospective.
   * @param {string} chainId - chain identity.
   * @param {string} id - the lesson, L1, L2, ...
   * @param {boolean} adopt - written into the workspace's `.relay/defaults.json`, or not.
   * @param {string} at - the retrospective it was shown from.
   * @param {string} [seen] - the content of that file it was shown beside.
   * @returns {{ ok: true, chainId: string, id: string, adopted: boolean, approved?: boolean }}
   */
  decideLesson(chainId, id, adopt, at, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof adopt !== 'boolean') throw new RelayError('invalid', 'adopt must be true or false')
    return this.engine.decideLesson({ chainId, id, adopt, at, seen, by: 'pane' })
  }

  /**
   * Raise a chain's handoff cap after it ran out.
   * @param {string} chainId - chain identity.
   * @param {number} maxHandoffs - the new cap.
   * @returns {object} the new status.
   */
  raiseHandoffLimit(chainId, maxHandoffs) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (!Number.isInteger(maxHandoffs) || maxHandoffs < 1 || maxHandoffs > 1000) {
      throw new RelayError('invalid', 'maxHandoffs must be an integer from 1 to 1000')
    }
    return this.engine.raiseHandoffLimit({ chainId, maxHandoffs })
  }

  /**
   * GitHub #124 5.4: refuse a press drawn for another blocker than the one there now.
   * @param {string} chainId - chain identity.
   * @param {string|null|undefined} sessionId - the worker whose blocker it is; none for the chain's.
   * @param {string|undefined} seen - what the pane showed (`blockerSeen`); absent for the bot, whose card ends with its question.
   * @returns {void}
   */
  assertSeen(chainId, sessionId, seen) {
    if (typeof seen !== 'string') return
    const { chain } = this.engine.findChain(chainId)
    const holder = typeof sessionId === 'string' ? chain.sessions.find(session => session.sessionId === sessionId) : chain
    if (blockerSeen(holder?.blocker) !== seen) throw new RelayError('invalid', '这项阻塞在你看过之后变了（换了问题、有人答了或已解除），这次没有执行；看过现在的内容再按')
  }

  /**
   * Clear a chain's blocker after a human did what it asked for.
   * @param {string} chainId - chain identity.
   * @param {string} [note] - what the human did, told to the session (GitHub #52).
   * @param {string} [sessionId] - a worker: only its own blocker is cleared.
   * @param {string} [seen] - see `assertSeen`.
   * @returns {object} the new status.
   */
  clearBlocker(chainId, note, sessionId, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    this.assertSeen(chainId, sessionId, seen)
    return this.engine.clearBlocker({ chainId, workers: false, note: typeof note === 'string' ? note : '', sessionId: typeof sessionId === 'string' ? sessionId : null })
  }

  /**
   * GitHub #54: settle a feature review that found a feature wrong after a human accepted its partial coverage.
   * @param {string} chainId - chain identity.
   * @param {string} featureId - the feature.
   * @param {boolean} reopen - true sends it back; false keeps it passed.
   * @returns {object} the outcome.
   */
  /**
   * GitHub #62: the human approves the workspace's .relay/defaults.json for a chain, or leaves it unused.
   * @param {string} chainId - chain identity.
   * @param {boolean} approve - true approves it.
   * @returns {object} the outcome.
   */
  decideProjectDefaults(chainId, approve) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.decideProjectDefaults({ chainId, approve: approve === true })
  }

  /**
   * Requirements of the origin documents the baseline left out: hand them to
   * the head, or leave them out of this chain with a reason.
   * @param {string} chainId - chain identity.
   * @param {boolean} hand - true hands them to the head.
   * @param {string} [reason] - why they are left out.
   * @returns {object} the outcome.
   */
  decideOriginGaps(chainId, hand, reason, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.decideOriginGaps({ chainId, hand: hand === true, reason: typeof reason === 'string' ? reason : undefined, seen })
  }

  /**
   * GitHub #98: confirm rulings, or overturn them with a note for the head.
   * @param {string} chainId - chain identity.
   * @param {string[]} ids - the rulings.
   * @param {boolean} confirm - true confirms; false overturns.
   * @param {string} [note] - what to do instead (overturning).
   * @param {string} [by] - who decided (the pane when left out).
   * @param {Object<string, string>} [seen] - M44: each ruling's `seen` as the pane showed it; the bot's card is
   *   versioned by its key instead (inboxAct finds no item once a ruling's text changed).
   */
  decideRulings(chainId, ids, confirm, note, by, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (seen !== undefined && seen !== null) {
      if (typeof seen !== 'object' || Array.isArray(seen)) throw new RelayError('invalid', 'seen must map each ruling to the seen value shown')
      const { chain } = this.engine.findChain(chainId)
      const moved = (Array.isArray(ids) ? ids.map(String) : []).filter(id => chain.rulings?.[id] !== undefined && seen[id] !== rulingSeen(chain.rulings[id]))
      if (moved.length > 0) throw new RelayError('invalid', `裁定 ${moved.join('、')} 在你看过之后被改写了，这次没有${confirm === true ? '确认' : '推翻'}；看过现在的文字再决定`)
    }
    return this.engine.decideRulings({ chainId, ids: Array.isArray(ids) ? ids.map(String) : [], confirm: confirm === true, note, by })
  }

  /** #120 1.2: a human reports a problem from the pane; the head verifies it like any other. */
  reportProblem(chainId, what) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.reportHumanProblem({ chainId, what: typeof what === 'string' ? what : '', by: 'pane' })
  }

  decideReviewDispute(chainId, featureId, reopen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.decideReviewDispute({ chainId, featureId, reopen: reopen === true })
  }

  /**
   * GitHub #53: the user's own words to the background session whose blocker waits for them, word for word.
   * @param {string} chainId - chain identity.
   * @param {string|null} sessionId - the worker whose blocker it is, or null for the chain's.
   * @param {string} text - the words.
   * @param {string} [by] - who sent them (the pane when left out).
   * @returns {object} the session the words went to.
   */
  sayToSession(chainId, sessionId, text, by, seen, target) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    this.assertSeen(chainId, sessionId, seen)
    return this.engine.sayToSession({ chainId, sessionId: typeof sessionId === 'string' ? sessionId : null, text, by: typeof by === 'string' ? by : 'pane', seen, expectedTarget: target })
  }

  /**
   * H14: answer a head's ask_user_question from the relay to-dos; the answer goes back to its tool call.
   * @param {string} chainId - chain identity.
   * @param {string} id - the question's id (the to-do's action.id).
   * @param {number|null} choice - an option of a one-question card (counted from 0), or null to answer in words.
   * @param {string} [text] - the answer in words.
   * @returns {object} what went back.
   */
  answerQuestion(chainId, id, choice, text) {
    if (typeof chainId !== 'string' || chainId.length === 0) throw new RelayError('invalid', 'chainId is required')
    return answerHeadQuestion(this.engine, { chainId, id: String(id ?? ''), ...(Number.isInteger(choice) ? { choice } : { text }) })
  }

  /**
   * A human picked one of the options a blocker offered (the chain's, or a worker's own with sessionId).
   * @param {string} chainId - chain identity.
   * @param {string|null} sessionId - the worker whose blocker it is; none for the chain's.
   * @param {number} choice - index of the option picked.
   * @param {string} [seen] - see `assertSeen`.
   * @returns {object} what was picked.
   */
  answerBlocker(chainId, sessionId, choice, seen) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    this.assertSeen(chainId, sessionId, seen)
    return this.engine.answerBlocker({ chainId, sessionId: sessionId ?? null, choice })
  }

  /**
   * GitHub #126: take a waiting delegation out of the line, or move it to the front.
   * @param {string} chainId - chain identity.
   * @param {string} id - the entry's id, as the status lists it.
   * @param {boolean} [first] - move it to the front instead.
   * @returns {object} its features and the line now.
   */
  changeQueue(chainId, id, first) {
    if (typeof chainId !== 'string' || chainId.length === 0) throw new RelayError('invalid', 'chainId is required')
    if (typeof id !== 'string' || id.length === 0) throw new RelayError('invalid', 'id is required')
    return this.engine.changeQueue({ chainId, id, first: first === true })
  }

  /**
   * K36: send a delegated worker its continue prompt now.
   * @param {string} chainId - chain identity.
   * @param {string} sessionId - worker session.
   * @returns {object} whether it was sent, and why not.
   */
  async continueWorker(chainId, sessionId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new RelayError('invalid', 'sessionId is required')
    }
    const first = this.engine.continueWorker({ chainId, sessionId })
    if (first.loading !== true) return first
    // H05: a worker the Host had not loaded is loaded first, then sent its continue prompt.
    const loaded = await this.engine.reviveSession(chainId, sessionId)
    if (!loaded.ok) return { chainId, sessionId, sent: false, reason: `the DSH Host could not load the session: ${loaded.reason}` }
    return this.engine.continueWorker({ chainId, sessionId })
  }

  /**
   * Take a delegated worker's unfinished features back to the chain.
   * @param {string} chainId - chain identity.
   * @param {string} sessionId - worker session.
   * @returns {object} the reclaimed features.
   */
  reclaimWorker(chainId, sessionId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new RelayError('invalid', 'sessionId is required')
    }
    return this.engine.reclaimDelegation({ chainId, sessionId })
  }

  /**
   * Search one chain's memory for lines containing every word of the query.
   * @param {string} chainId - chain identity.
   * @param {string} query - words to look for.
   * @returns {object} matches.
   */
  recall(chainId, query) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    return this.engine.recall({ chainId, query, limit: 50 })
  }

  /** The running configuration plus whether this Host can persist a change. */
  getConfig() {
    return {
      config: masked(this.engine.config),
      revision: this.configRevision,
      editable: this.engine.ctx.get('configEditor') !== undefined,
    }
  }

  /**
   * Validate a full config object and persist it to the profile patch.
   * L16: only the settings that differ from their defaults are written. M26: the Loader commits a change to numeric
   * settings into the running plugin (volatile); any other change reloads it.
   * @param {object} config - complete configuration.
   * @returns {Promise<object>} the accepted configuration, and warnings about it (M41).
   */
  async saveConfig(config, revision) {
    if (revision !== undefined && revision !== this.configRevision) {
      throw new RelayError('invalid', '设置已在其他窗口变更或服务已重启，请重新加载。')
    }
    const editor = this.engine.ctx.get('configEditor')
    if (editor === undefined) {
      throw new RelayError('invalid', 'this Host cannot edit profile configuration')
    }
    const entry = editor.entries().find(candidate => candidate.options.id === 'longtask-relay')
    if (entry === undefined) {
      throw new RelayError('notFound', 'the longtask-relay row is not a uniquely addressed profile entry')
    }
    // GitHub #75: a credential sent back as it was read (SECRET_SET) keeps the stored value.
    const kept = Object.fromEntries(SECRET_KEYS.filter(key => config?.[key] === SECRET_SET).map(key => [key, this.engine.config[key]]))
    // X10: a combination the plugin or the Host cannot work with is refused with a message the settings page shows.
    let resolved
    try {
      resolved = resolveConfig({ ...this.defaults, ...config, ...kept })
    } catch (error) {
      throw new RelayError('invalid', error instanceof Error ? error.message : String(error))
    }
    // M09: a CNY cap nothing is priced against would never stop a chain; refuse it rather than save it silently.
    const unpriced = unpricedCapIssue(resolved)
    if (unpriced !== undefined) throw new RelayError('invalid', unpriced)
    const compaction = editor.entries().find(candidate => candidate.options?.id === 'compaction-basic')
    const issue = hostLimitIssue(resolved, compaction === undefined ? null : compaction.options.config)
    if (issue !== undefined) throw new RelayError('invalid', issue)
    // L16: the Feishu secret and the webhook address go to the Host's credential service, never into the patch.
    const credentials = credentialsOf(this.engine.ctx)
    if (credentials !== undefined) {
      const changed = Object.fromEntries(CREDENTIAL_KEYS.filter(key => resolved[key] !== this.engine.config[key]).map(key => [key, resolved[key]]))
      await storeCredentials(credentials, changed)
      Object.assign(this.engine.config, changed)
    }
    const previousRevision = this.configRevision
    this.configRevision = randomUUID()
    try {
      await editor.edit(entry, current => rowToWrite(current ?? {}, resolved, credentials === undefined ? [] : CREDENTIAL_KEYS))
    } catch (error) {
      this.configRevision = previousRevision
      throw error
    }
    // The audit says that a credential is set, not what it is (GitHub #36: a webhook URL carries a token).
    appendHostAudit({ kind: 'config.saved', actor: 'host', detail: { config: masked(resolved) } }, this.home)
    // M41: saved as asked, with a warning the settings page shows (on Windows the notifier does not run such a command).
    const warning = noticeCommandWarning(resolved.notifyCommand)
    return { config: masked(resolved), revision: this.configRevision, warnings: warning === null ? [] : [warning] }
  }

  /**
   * Whether this package's git working tree is behind its upstream branch.
   * `entryId` is the profile entry a reload would toggle; null when the Host
   * cannot name it, in which case the user reloads from the plugin page.
   * @returns {Promise<object>} update facts.
   */
  async checkUpdate() {
    const check = await checkPluginUpdate()
    return { ...check, entryId: this.engine.ctx.fiber?.entry?.id ?? null }
  }

  /**
   * Fast-forward the working tree to its upstream branch.
   * @returns {Promise<object>} whether the tree changed and whether a reload is needed.
   */
  async applyUpdate() {
    const result = await applyPluginUpdate()
    return { ...result, entryId: this.engine.ctx.fiber?.entry?.id ?? null }
  }
}

/**
 * L22: the caller of the current Remote call when it is not the Host's owner, as the protocol's `principalOf` reads it
 * (the profile cannot import the protocol package, so the rule is written here): `undefined` for the owner and for
 * in-process code outside a Remote call (this plugin's Feishu sidecar, the Host's own plugins).
 * @param {object|undefined} invocation - `ctx.invocation`.
 * @returns {object|undefined} the non-owner principal.
 */
export function principalOf(invocation) {
  const principal = invocation?.peer?.principal
  return principal === undefined || principal === null || principal.kind === 'owner' ? undefined : principal
}

/**
 * M47: a read's answer with its revision (a digest of the content). When the panel sends back the revision it holds
 * and nothing changed, only `{ unchanged: true, revision }` goes over the wire.
 * @param {object} value - the full answer.
 * @param {unknown} since - the revision the panel holds, if any.
 * @returns {object} the answer with `revision`, or the unchanged marker.
 */
export function revisioned(value, since) {
  const revision = createHash('sha1').update(JSON.stringify(value)).digest('hex').slice(0, 16)
  return since === revision ? { unchanged: true, revision } : { ...value, revision }
}

/** L22: the audit actor of a call: the owner is the person at the pane (`human`); anyone else is named by kind. */
export const actorOf = principal => (principal === undefined ? 'human' : `principal:${String(principal.kind)}`)

/** L22: the methods that only read; every other one is an action only a person (the Host's owner) takes. */
export const READ_METHODS = new Set(['listChains', 'listDeleted', 'chainDetail', 'chainAudit', 'chainDoc', 'sessionView', 'recall', 'getConfig', 'previewCluster'])

/**
 * L22: refuse an action from a caller that is not the Host's owner, and audit who it was. The Gateway calls a method
 * on a view of the service bound to the call's Context, so `this.ctx.invocation` is the call (see provideRelay).
 * @param {RelayRemote} remote - the service view the method was called on.
 * @param {string} method - the method.
 * @param {unknown} chainId - the method's first argument (a chain for most actions).
 */
function personOnly(remote, method, chainId) {
  let invocation
  try {
    invocation = remote.ctx?.invocation
  } catch {
    invocation = undefined
  }
  const principal = principalOf(invocation)
  if (principal === undefined) return
  const event = { kind: 'remote.refused', actor: actorOf(principal), detail: { method, principal } }
  let found = null
  try {
    found = typeof chainId === 'string' ? remote.engine.findChain(chainId) : null
  } catch {
    found = null
  }
  if (found !== null) remote.engine.record(found.store, found.chain.chainId, event)
  else appendHostAudit(event, remote.home)
  throw new RelayError('invalid', `relay/${method} 只有这台主机的主人能做；这次调用来自 ${String(principal.kind)}，没有执行`)
}

/** Methods that only read a chain, or that act on the Host rather than one chain. */
const NOT_CHAIN_WRITES = new Set(['listChains', 'listDeleted', 'chainDetail', 'chainAudit', 'chainDoc', 'sessionView', 'previewCluster', 'recall', 'getConfig', 'saveConfig', 'checkUpdate', 'applyUpdate'])

/** Review of 1.15.0 (H15): a panel action on a chain another DSH on this computer drives says so instead of acting. */
const chainHere = (remote, chainId) => remote.engine.assertChainHere?.(chainId)

// L22: every action goes through personOnly first, then (H15) a chain write through chainHere. The wrapper keeps each
// method's own parameter list in its source, because the Gateway reads the parameter names from the method's text
// (see the file header).
for (const method of METHODS) {
  if (READ_METHODS.has(method)) continue
  const original = RelayRemote.prototype[method]
  const source = Function.prototype.toString.call(original)
  const params = source.slice(source.indexOf('(') + 1, source.indexOf(')')).trim()
  // An async method refuses with a rejected promise, as it did before the wrapper.
  const async = original.constructor.name === 'AsyncFunction'
  const here = NOT_CHAIN_WRITES.has(method) ? '' : async ? 'try { chainHere(this, arguments[0]) } catch (error) { return Promise.reject(error) } ' : 'chainHere(this, arguments[0]); '
  // eslint-disable-next-line no-new-func -- the wrapper must carry the original's parameter names in its source text.
  const wrapped = new Function('original', 'personOnly', 'chainHere', `return function ${method}(${params}) { personOnly(this, ${JSON.stringify(method)}, arguments[0]); ${here}return original.apply(this, arguments) }`)(original, personOnly, chainHere)
  Object.defineProperty(RelayRemote.prototype, method, { value: wrapped, writable: true, configurable: true })
}

Object.defineProperty(RelayRemote.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: {
    version: 1,
    methods: METHODS.map(method => ({ method, invocation: { kind: 'direct' } })),
  },
})

/**
 * Publish the namespace on a Cordis context.
 * @param {object} ctx - plugin context.
 * @param {RelayRemote} service - the remote instance.
 */
export function provideRelay(ctx, service) {
  // L22: a traceable service, as a Cordis Service is: a view of it got from the Context the Gateway builds for a call
  // reads that Context as `this.ctx`, so `this.ctx.invocation` names the caller (typert-protocol bindTypertRemote).
  service.ctx = ctx
  Object.defineProperty(service, Symbol.for('cordis.tracker'), { configurable: true, value: { associate: 'relay', property: 'ctx' } })
  Object.defineProperty(service, 'typertRemote', {
    configurable: true,
    value: Object.freeze({ service, serviceKey: 'relay', namespace: 'relay' }),
  })
  ctx.provide('relay', service)
}
