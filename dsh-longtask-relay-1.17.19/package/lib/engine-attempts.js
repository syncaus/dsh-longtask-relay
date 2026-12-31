/**
 * #120 batch 2: how often one feature failed. Review send-backs add up; failed verify runs add up while in a row (a pass
 * clears them). At FEATURE_FAILURES_MAX of either the feature must be replanned before it is passed or delegated again:
 * a worker that holds it gives it back, and the head replans it (relay_checkpoint replan, or addFeatures with splitFrom).
 * Kept on the chain record (`chain.attempts[id]`), so a new session or a restarted relayd keeps counting.
 * Installed on RelayEngine.prototype by engine.js, so `this` is the engine.
 * Import lib/engine.js, never this module on its own: the two import each other, and engine.js must load first.
 */
import { RelayError } from './chain-store.js'
import { renderReplanNotice, renderReplanReclaimNotice } from './prompts.js'
import { MISSING_MODULE } from './engine-verify.js'
import { preconditionFailed, shellSyntaxError } from './verify.js'

/** #120 2.1: review send-backs in all, or failed verify runs in a row, after which a feature is replanned. */
export const FEATURE_FAILURES_MAX = 3
/** #120 2.3: replans after which reaching the limit again asks the human. */
export const REPLANS_MAX = 2
const FIELD_MAX = 2000
/** #120 2.3: what the human picks for a feature replanned twice that failed again; the first is recommended. */
export const REPLAN_ASK_OPTIONS = [
  '先交付能过的部分：没过的验收条目写进待办，这个功能按部分覆盖请你接受',
  '停下这个功能，先做完其他的，最后由我处理',
  '换一个全新的做法再试一轮',
]

const text = value => (typeof value === 'string' ? value.trim() : '')

/**
 * #120 live run: what a failed command said, short: the line that names the error first (a stack trace pushed it out of
 * the last characters, and the human was asked about "at ModuleJob.run ..."), then the end of the output.
 * @param {string} output - the end of the command's output.
 * @returns {string} at most about 400 characters.
 */
export function failureExcerpt(output) {
  const whole = String(output ?? '').replace(/\r\n/g, '\n').trim()
  const tail = whole.slice(-400)
  const line = whole.split('\n').map(entry => entry.trim()).find(entry => /^(\w*(Error|Exception)\b.*:|error\b|FAIL|✖|not ok\b)/i.test(entry))
  if (line === undefined || tail.includes(line)) return tail
  return `${line.slice(0, 250)} … ${whole.slice(-150)}`
}

export const attemptMethods = {
  /** #120 2.1: a feature's counts: { reviews, verifies, replans, hold?, last?, lastReview?, cause?, change? }. */
  attemptsOf(chain, id) {
    return { reviews: 0, verifies: 0, replans: 0, ...(chain.attempts?.[id] ?? {}) }
  },

  /**
   * #120 2.1: count one failure of a feature: a review that sent it back ('reviews') or a verify run that failed
   * ('verifies'). Reaching the limit holds it for a replan (`replanNeeded`).
   * @param {string} chainId - chain identity.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} id - the feature.
   * @param {'reviews'|'verifies'} kind - what failed.
   * @param {string} cause - what it failed on, for the head.
   */
  countFailure(chainId, store, id, kind, cause) {
    const at = new Date().toISOString()
    let reached = false
    store.update(chainId, (record) => {
      const next = { reviews: 0, verifies: 0, replans: 0, ...(record.attempts?.[id] ?? {}) }
      // DSH #7, 8: every send-back of the feature, for the person at acceptance; `reviews` starts again at a replan.
      if (kind === 'reviews') next.sentBack = (next.sentBack ?? next.reviews) + 1
      next[kind] += 1
      next.last = { kind, cause: cause.slice(0, FIELD_MAX), at }
      if (kind === 'reviews') next.lastReview = cause.slice(0, FIELD_MAX)
      if (next.hold === undefined && (next.reviews >= FEATURE_FAILURES_MAX || next.verifies >= FEATURE_FAILURES_MAX)) {
        // #120 2.3: replanned twice already: the human decides, not a third replan.
        next.hold = next.replans >= REPLANS_MAX ? 'ask' : 'replan'
        reached = true
      }
      record.attempts = { ...(record.attempts ?? {}), [id]: next }
    })
    this.statusCache = null
    if (reached) this.replanNeeded(chainId, store, id)
  },

  /**
   * #120 2.1: count the failed runs of a verify report, leaving out the four that say nothing of the work: a run that
   * timed out, one held on other sessions' uncommitted work (#96), and one that only lacked a dependency.
   * (A flaky one, #112, passed on its second run and is no failure.)
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {Array<{ id: string, command: string, exitCode: number|null, timedOut?: boolean, blockedBy?: string[], outputTail?: string }>} failed - the failed runs.
   * @param {string} [where] - 'final' for the final run of a finish.
   * @returns {Map<string, number>} the counted features with their count now.
   */
  countVerifyFailures(chain, store, failed, where) {
    const counted = new Map()
    // Review of #120: this relayd is stopping and killed the commands itself; that says nothing of the work.
    if (this.unloaded) return counted
    for (const item of failed) {
      // codex-relay #8: nor one that stopped at a precondition, before it judged the feature.
      if (preconditionFailed(item) || item.timedOut === true || Array.isArray(item.blockedBy) || MISSING_MODULE.test(String(item.outputTail ?? ''))) continue
      // Review of 1.15.0 (M28): a command that never passed and that its shell could not parse was written for another
      // shell: not counted, and marked so the corrected command may take its place without a proposal.
      if (shellSyntaxError(item.outputTail) && !this.ranGreen(chain.chainId, store, item.command)) {
        store.update(chain.chainId, (record) => {
          record.attempts = { ...(record.attempts ?? {}), [item.id]: { reviews: 0, verifies: 0, replans: 0, ...(record.attempts?.[item.id] ?? {}), shellSyntax: item.command } }
        })
        continue
      }
      const tail = failureExcerpt(item.outputTail)
      this.countFailure(chain.chainId, store, item.id, 'verifies', `${where === 'final' ? 'the final run of a finish: ' : ''}verify \`${item.command}\` exited ${item.exitCode ?? 'none'}${tail ? `: ${tail}` : ''}`)
      counted.set(item.id, this.attemptsOf(store.readChain(chain.chainId) ?? chain, item.id).verifies)
    }
    return counted
  },

  /**
   * M28: whether a verify command ever exited 0 in this chain (`chain.verifyGreen`, kept by the engine's runCommand).
   * @returns {boolean}
   */
  ranGreen(chainId, store, command) {
    return (store.readChain(chainId)?.verifyGreen ?? []).includes(command)
  },

  /**
   * M28: a feature's verify command never passed and its last counted-out run failed on its shell's syntax: a new
   * command replaces it without a proposal.
   * @returns {boolean}
   */
  shellSyntaxReplaceable(chainId, store, id, command) {
    const record = store.readChain(chainId)
    return record?.attempts?.[id]?.shellSyntax === command && !(record?.verifyGreen ?? []).includes(command)
  },

  /** #120 2.1: a verify run passed: the failed runs in a row start again from 0. */
  clearVerifyFailures(chain, store, ids) {
    const due = ids.filter(id => (chain.attempts?.[id]?.verifies ?? 0) > 0)
    if (due.length === 0) return
    store.update(chain.chainId, (record) => {
      for (const id of due) if (record.attempts?.[id] !== undefined) record.attempts[id] = { ...record.attempts[id], verifies: 0 }
    })
    this.statusCache = null
  },

  /**
   * #120 2.2: a feature reached the limit: a live worker that holds it gives it back and goes on with its others; the
   * worker and the head are told the counts and the last cause.
   */
  replanNeeded(chainId, store, id) {
    const chain = store.readChain(chainId)
    if (chain === undefined) return
    const counts = this.attemptsOf(chain, id)
    const feature = store.readFeatures(chainId)?.features.find(entry => entry.id === id)
    const owner = typeof feature?.assignedSessionId === 'string' ? chain.sessions.find(session => session.sessionId === feature.assignedSessionId) : undefined
    const worker = owner !== undefined && this.isWorker(owner) && (owner.retiredAt === null || owner.retiredAt === undefined) ? owner : undefined
    if (worker !== undefined) store.patchFeatures(chainId, [{ id, assignedSessionId: null }])
    const at = new Date().toISOString()
    this.record(store, chainId, { kind: 'feature.replan-needed', actor: 'system', detail: { id, reviews: counts.reviews, verifies: counts.verifies, replans: counts.replans, cause: counts.last?.cause.slice(0, 500) ?? '', ...(worker === undefined ? {} : { reclaimedFrom: worker.sessionId }) } })
    store.appendProgress(chainId, `- [${at}] ${id} must be replanned: ${counts.reviews} review send-backs, ${counts.verifies} failed verify runs in a row${worker === undefined ? '' : `; taken back from ${worker.sessionId}`}\n`)
    const input = { chainId, featureId: id, reviews: counts.reviews, verifies: counts.verifies, replans: counts.replans, max: FEATURE_FAILURES_MAX, cause: counts.last?.cause ?? '', ask: counts.hold === 'ask' }
    if (counts.hold === 'ask') this.raiseReplanAsk(chainId, store)
    if (worker !== undefined) {
      this.syncWorkerGoal(chain, store, worker)
      try {
        this.notifyAgent(this.ctx.get('agents')?.get(worker.sessionId), renderReplanReclaimNotice(input))
      } catch (error) {
        this.warn(`could not tell ${worker.sessionId} that ${id} was taken back for a replan: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const notice = renderReplanNotice({ ...input, reclaimedFrom: worker?.sessionId })
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    if (head !== undefined) {
      try {
        if (this.notifyAgent(head, notice)) return
      } catch (error) {
        this.warn(`could not tell the head of ${chainId} that ${id} must be replanned: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.keepUntold(store, chainId, 'head', notice)
  },

  /** #120 2.2: the refusal of a pass or a delegation of a feature that waits for its replan, or undefined. */
  replanRefusal(chain, id) {
    const counts = chain.attempts?.[id]
    if (counts?.hold === 'ask') return `feature ${id} reached the failure limit again after ${counts.replans} replans: a human decides what happens to it (the chain's blocker; you are told their pick). Until then it is not passed, delegated or replanned: go on with the other features.`
    if (counts?.hold !== 'replan') return undefined
    return `feature ${id} failed ${counts.reviews} reviews and ${counts.verifies} verify runs in a row and must be replanned before it is passed or delegated again. The chain's head replans it: relay_checkpoint replan [{ id: "${id}", cause: "why it kept failing", change: "what is done differently now" }] in a checkpoint that does not pass it, or split it with addFeatures entries whose splitFrom is "${id}" (and a reason). Do not send the same work again.`
  },

  /**
   * #120 2.2: what is wrong with a replan, or undefined; checked before anything is written.
   * @param {object} chain - chain record.
   * @param {unknown} replan - [{ id, cause, change }].
   * @returns {string|undefined} the problem.
   */
  replanProblem(chain, replan) {
    if (replan === undefined) return undefined
    if (!Array.isArray(replan) || replan.length === 0) return 'replan must be a list of { id, cause, change }'
    for (const [index, entry] of replan.entries()) {
      if (entry === null || typeof entry !== 'object') return `replan ${index + 1} must be { id, cause, change }`
      const lacking = ['id', 'cause', 'change'].filter(field => text(entry[field]).length === 0)
      if (lacking.length > 0) return `replan ${index + 1} lacks ${lacking.join(', ')}: give the feature (id), why it kept failing (cause) and what is done differently now (change)`
      const long = ['cause', 'change'].find(field => entry[field].length > FIELD_MAX)
      if (long !== undefined) return `replan ${index + 1}: ${long} is longer than ${FIELD_MAX} characters`
      const counts = chain.attempts?.[text(entry.id)]
      if (counts?.hold === 'ask') return this.replanRefusal(chain, text(entry.id))
      if (counts?.hold !== 'replan') return `${text(entry.id)} does not wait for a replan: only a feature that reached ${FEATURE_FAILURES_MAX} review send-backs or failed verify runs in a row is replanned`
      if (typeof counts.change === 'string' && counts.change === text(entry.change)) return `${text(entry.id)}: the change is the same as at its last replan; say what is done differently this time, or split it (addFeatures with splitFrom)`
    }
    return undefined
  },

  /**
   * #120 2.2: write replans: the counts start again, replans goes up; logged in decisions.md and the audit.
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} by - the session.
   * @param {Array<{ id: string, cause: string, change: string, split?: string[] }>} entries - checked with `replanProblem`.
   * @returns {string[]} the features replanned.
   */
  recordReplans(chain, store, by, entries) {
    if (entries.length === 0) return []
    const at = new Date().toISOString()
    store.update(chain.chainId, (record) => {
      const all = { ...(record.attempts ?? {}) }
      for (const entry of entries) {
        const { hold: _hold, ...rest } = { reviews: 0, verifies: 0, replans: 0, ...(all[entry.id] ?? {}) }
        all[entry.id] = { ...rest, reviews: 0, verifies: 0, replans: rest.replans + 1, cause: entry.cause, change: entry.change, replannedAt: at }
      }
      record.attempts = all
    })
    const written = store.readChain(chain.chainId)?.attempts ?? {}
    for (const entry of entries) {
      const replans = written[entry.id].replans
      store.appendLedger(chain.chainId, 'decisions', `- [${at}] replan ${replans} of ${entry.id}: cause — ${entry.cause.slice(0, 500)}; change — ${entry.change.slice(0, 500)}`)
      this.record(store, chain.chainId, { kind: 'feature.replanned', actor: by, detail: { id: entry.id, replans, cause: entry.cause.slice(0, 500), change: entry.change.slice(0, 500), ...(entry.split === undefined ? {} : { split: entry.split }) } })
    }
    this.noteProgress(store, chain.chainId, `- [${at}] replanned ${entries.map(entry => entry.id).join(', ')}\n`)
    this.statusCache = null
    return entries.map(entry => entry.id)
  },

  /**
   * #120 2.2: the replans a checkpoint makes: its replan entries, and the features its addFeatures split (splitFrom)
   * that wait for one.
   */
  replansOf(chain, replan, addFeatures, reason) {
    const entries = (replan ?? []).map(entry => ({ id: text(entry.id), cause: text(entry.cause), change: text(entry.change) }))
    const parts = new Map()
    for (const added of Array.isArray(addFeatures) ? addFeatures : []) {
      const from = text(added?.splitFrom)
      if (chain.attempts?.[from]?.hold !== 'replan' || entries.some(entry => entry.id === from)) continue
      parts.set(from, [...(parts.get(from) ?? []), text(added.id)])
    }
    for (const [id, split] of parts) entries.push({ id, cause: text(reason) || 'split', change: `split into ${split.join(', ')}`, split })
    return entries
  },

  /**
   * #120 2.3: put a feature that waits for the human's decision to them as the chain's blocker: three options, the
   * recommended one not another try. Raised by the plugin, so no session's autoPick takes it. Not over another
   * blocker: it waits until that one is cleared (recordBlocker(null) calls this again).
   */
  raiseReplanAsk(chainId, store) {
    const chain = store.readChain(chainId)
    if (chain === undefined || chain.blocker != null || ['done', 'failed'].includes(chain.status)) return
    const waiting = Object.entries(chain.attempts ?? {}).find(([, counts]) => counts.hold === 'ask')
    if (waiting === undefined) return
    const [id, counts] = waiting
    const title = store.readFeatures(chainId)?.features.find(entry => entry.id === id)?.title ?? ''
    const cause = String(counts.last?.cause ?? '').slice(0, 300)
    this.recordBlocker(store, chainId, {
      kind: 'decision',
      who: 'human',
      action: `功能 ${id}「${title}」重新规划 ${counts.replans} 次后又到失败上限（评审退回 ${counts.reviews} 次，verify 连续没过 ${counts.verifies} 次）。最近一次：${cause}。这个功能怎么处理？`,
      options: REPLAN_ASK_OPTIONS,
      recommend: { option: 1, why: '再试一轮已经失败过两次；先交付能过的部分，没过的条目进待办，不挡其他功能和收尾' },
      replanOf: id,
    })
    this.record(store, chainId, { kind: 'feature.replan-asked', actor: 'system', detail: { id, replans: counts.replans, reviews: counts.reviews, verifies: counts.verifies } })
  },

  /**
   * #120 2.3: the human answered or cleared the question about a feature: its counts start again (replans stay, so
   * reaching the limit again asks again).
   * @param {string} how - their pick, or that they cleared it.
   */
  settleReplanAsk(chain, store, id, how) {
    if (chain.attempts?.[id]?.hold !== 'ask') return
    store.update(chain.chainId, (record) => {
      const { hold: _hold, ...rest } = record.attempts[id]
      record.attempts = { ...record.attempts, [id]: { ...rest, reviews: 0, verifies: 0 } }
    })
    this.record(store, chain.chainId, { kind: 'feature.replan-decided', actor: 'human', detail: { id, how: how.slice(0, 300) } })
    this.statusCache = null
  },

  /** #120 2.2: refuse passing, in this checkpoint, a feature that waits for its replan. */
  assertNoReplanPass(chain, features) {
    for (const update of Array.isArray(features) ? features : []) {
      if (update?.passes !== true) continue
      const refused = this.replanRefusal(chain, update.id)
      if (refused !== undefined) throw new RelayError('replan_required', refused)
    }
  },
}
