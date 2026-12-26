/**
 * GitHub #27 (phase two, first item): the mapping review before coding. A chain started with a source baseline has a
 * fresh read-only session check every feature's acceptance items against the source text and pass bar it maps,
 * before the list is frozen (acceptance is sealed with it). engine.js installs these methods on RelayEngine.prototype,
 * so `this` is the engine. Import lib/engine.js, never this module on its own.
 * Spec: docs/specs/2026-12-10-mapping-review-spec.md.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { RELAY_CODES, RelayError } from './chain-store.js'
import { FEATURE_REVIEW_RETRY_MS, FEATURE_REVIEW_TIMEOUT_MS, relayMessage } from './engine.js'
import { dependencyProblems } from './dependencies.js'
import { unwalkedPages } from './journeys.js'
import { renderMappingReviewNotice, renderMappingReviewPrompt } from './prompts.js'
import { sessionTitle } from './labels.js'

/** Failed rounds before an unresolved review stops holding the freeze (its findings go on to the final review). */
export const MAPPING_REVIEW_ROUNDS = 3
/** GitHub #43: checkpoints whose review session did not open before the list is frozen without the review. */
export const MAPPING_OPEN_TRIES = 3

const hasAcceptance = feature => Array.isArray(feature?.acceptance) && feature.acceptance.some(item => typeof item === 'string' && item.trim().length > 0)

export const mappingMethods = {
  /**
   * What the review judges, as one hash: every feature's id, title, acceptance, sources, files, dependsOn and keepWhole
   * (M53: the review asks for both, so a list changed only there is judged again), the journeys, the exclusions, the
   * "## Code map" of PLAN.md (it decides which missing paths are new), and the baseline. A change after a passed review
   * asks for another; a change after a failed one (GitHub #33: only files or the code map fixed) is judged again.
   * @param {object} document - normalized features.
   * @param {{ hash: string }} baseline - the loaded baseline.
   * @param {string} [codeMap] - the code map section of PLAN.md.
   * @returns {string} sha256 hex.
   */
  mappingHash(document, baseline, codeMap = '') {
    const content = {
      features: (document?.features ?? []).map(feature => ({ id: feature.id, title: feature.title, acceptance: feature.acceptance ?? [], sources: feature.sources ?? [], files: Array.isArray(feature.files) ? feature.files : [], dependsOn: Array.isArray(feature.dependsOn) ? feature.dependsOn : [], ...(feature.journey ? { journey: feature.journey } : {}), ...(feature.noJourney ? { noJourney: feature.noJourney } : {}), ...(feature.keepWhole ? { keepWhole: feature.keepWhole } : {}) })),
      excluded: (document?.excludedSources ?? []).map(entry => ({ id: entry.id, reason: entry.reason })),
      baseline: baseline.hash,
      codeMap,
    }
    return createHash('sha256').update(JSON.stringify(content)).digest('hex')
  },

  /**
   * The "## Code map" section of the chain's PLAN.md, up to the next heading of the same level; empty when there is none.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @param {string} chainId - chain identity.
   * @returns {string} the section, line endings normalized.
   */
  codeMapOf(store, chainId) {
    let text
    try {
      text = readFileSync(store.paths(chainId).plan, 'utf8').replace(/\r\n/g, '\n')
    } catch {
      return ''
    }
    const start = text.search(/^## Code map\b/m)
    if (start < 0) return ''
    const rest = text.slice(start)
    const end = rest.slice(1).search(/^## /m)
    return (end < 0 ? rest : rest.slice(0, end + 1)).trim()
  },

  /**
   * Whether the mapping review lets the list be frozen now: chains without a baseline, or with independentReview off,
   * always; otherwise a review that
   * passed for the list as it stands, or one that ended without holding it (capped, skipped).
   * @param {object} chain - chain record.
   * @param {import('./chain-store.js').ChainStore} store - its store.
   * @returns {boolean} true when the freeze may go ahead.
   */
  mappingAllowsFreeze(chain, store) {
    // It is an independent review: the switch that turns the final review off turns this one off too.
    if (chain.sources == null || !this.config.independentReview) return true
    const state = chain.mappingReview ?? null
    if (state?.status === 'capped' || state?.status === 'skipped') return true
    if (state?.status !== 'passed') return false
    const loaded = this.baselineFor(chain)
    if (loaded?.baseline === undefined) return false
    return state.hash === this.mappingHash(store.readFeatures(chain.chainId), loaded.baseline, this.codeMapOf(store, chain.chainId))
  },

  /**
   * Open the review when the list is ready for it: baseline confirmed, every item mapped, acceptance on every feature,
   * not frozen, and this content not judged yet. A failed round is not run again on the same content: the head is
   * told to change it first. Never throws.
   * @param {string} chainId - chain identity.
   * @returns {object|null} the review state after the call, or null when the chain has no baseline.
   */
  maybeStartMappingReview(chainId) {
    // H15: only the DSH that holds the chain runs its mapping review. P60: a claim that cannot write warns, not throws.
    try {
      if (!this.claims.claim(chainId)) return null
    } catch (error) {
      this.warn(`could not claim ${chainId} for its mapping review: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
    try {
      const { chain, store } = this.findChain(chainId)
      if (chain.sources == null) return null
      const state = chain.mappingReview ?? null
      // A round marked running that this process does not run any more (Host restarted, the timer and the reviewer
      // are gone) is run again: otherwise nothing would ever end it.
      const live = state?.status === 'running' && this.mappingRuns.has(chain.chainId)
      if (live || this.mappingAllowsFreeze(chain, store)) return state
      if (!['initializing', 'planning', 'active', 'paused'].includes(chain.status)) return state
      if (this.fingerprints.get(chain.chainId) !== undefined || this.guard.armed(chain.chainId)) return state
      if (chain.status === 'planning' && !Array.isArray(chain.launchPlan?.groups)) return state
      const document = store.readFeatures(chain.chainId)
      if (document === undefined || document.features.length === 0 || (this.config.requireAcceptance && !document.features.every(hasAcceptance))) return state
      if (!this.sourcesAllowFreeze(chain, store)) return state
      const hash = this.mappingHash(document, this.baselineFor(chain).baseline, this.codeMapOf(store, chain.chainId))
      if (state?.status === 'failed' && state.hash === hash) return state
      const stale = state?.status === 'running'
      if (stale && typeof state.sessionId === 'string') this.retireFeatureReviewer(store, chain.chainId, state.sessionId, 'mapping-review-restarted')
      // GitHub #43: a round whose session never opened is the same round tried again, its tries counted.
      const unopened = state?.status === 'unopened'
      const round = stale || unopened ? state.round : (state?.round ?? 0) + 1
      const previous = state?.status === 'failed' ? { findings: state.findings, uncovered: state.uncovered } : stale || unopened ? state.previous ?? null : null
      const next = { round, failures: state?.failures ?? 0, ...(unopened || (stale && state.opens) ? { opens: state.opens } : {}), status: 'running', hash, ids: document.features.map(feature => feature.id), sessionId: null, findings: [], uncovered: [], at: new Date().toISOString(), previous }
      store.update(chain.chainId, (record) => { record.mappingReview = next })
      this.mappingRuns.add(chain.chainId)
      if (stale) this.record(store, chain.chainId, { kind: 'mapping-review.restarted', actor: 'system', detail: { round } })
      this.statusCache = null
      void this.startMappingReview(chain.chainId, round).catch((error) => {
        this.warn(`the mapping review of ${chain.chainId} failed: ${error instanceof Error ? error.message : String(error)}`)
      })
      return next
    } catch (error) {
      this.warn(`could not start the mapping review of ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  },

  /**
   * End a round without a verdict: it no longer holds the freeze. Only the round still running is ended.
   * @private
   */
  skipMappingReview(chainId, round, reason, { freeze = true } = {}) {
    const { chain, store } = this.findChain(chainId)
    if (chain.mappingReview?.status !== 'running' || chain.mappingReview.round !== round) return false
    const at = new Date().toISOString()
    const sessionId = chain.mappingReview.sessionId
    store.update(chain.chainId, (record) => { record.mappingReview = { ...record.mappingReview, status: 'skipped', reason, at } })
    this.mappingRuns.delete(chain.chainId)
    if (typeof sessionId === 'string') this.retireFeatureReviewer(store, chain.chainId, sessionId, 'mapping-review-skipped')
    this.record(store, chain.chainId, { kind: 'mapping-review.skipped', actor: 'system', detail: { round, reason: reason.slice(0, 300) } })
    store.appendProgress(chain.chainId, `- [${at}] warning: the mapping review (round ${round}) was skipped: ${reason.slice(0, 300)}. The list is frozen without it; the final review still judges against the source.\n`)
    this.statusCache = null
    this.tellMappingOutcome(chain.chainId, freeze ? this.freezeAfterMapping(chain.chainId, 'system') : false)
    return true
  },

  /** @private Open the reviewer session, send the prompt, and end the round if no verdict comes in time. */
  async startMappingReview(chainId, round) {
    const controller = this.ctx.get('sessionController')
    if (controller === undefined && typeof this.ctx.get('subagents')?.startActivation !== 'function') {
      // Synchronous, inside the checkpoint that asked: that checkpoint freezes the list itself, keeping the passes it
      // verified (a freeze here would reset them).
      this.skipMappingReview(chainId, round, 'no way to open a review session here', { freeze: false })
      return
    }
    const { chain, store } = this.findChain(chainId)
    const stillRunning = () => {
      const now = store.readChain(chain.chainId)
      return now?.mappingReview?.status === 'running' && now.mappingReview.round === round
    }
    // One deadline for the whole round, from now: waiting for a place, a session that never opens, and a reviewer that
    // never answers all end in it.
    const deadline = this.mappingReviewTimeoutMs ?? FEATURE_REVIEW_TIMEOUT_MS
    const waitUntil = Date.now() + deadline
    const timer = setTimeout(() => {
      try {
        this.skipMappingReview(chainId, round, `no verdict within ${Math.round(deadline / 60_000)} minutes`)
      } catch (error) {
        this.warn(`could not end the mapping review of ${chainId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }, deadline)
    timer.unref?.()
    const settled = store.readChain(chain.chainId) ?? chain
    const document = store.readFeatures(chain.chainId)
    // The features of this round (a feature appended since waits for the next one, which judges the changed list).
    const features = (document?.features ?? []).filter(feature => !Array.isArray(settled?.mappingReview?.ids) || settled.mappingReview.ids.includes(feature.id))
    const text = renderMappingReviewPrompt({
      chain: settled,
      truthDir: join(store.truthDir, chain.chainId),
      round,
      features,
      // A path the plan meant to change that is not there: new, or a plan never checked against the code.
      missingFiles: features.flatMap(feature => (Array.isArray(feature.files) ? feature.files : [])
        .filter(path => typeof path === 'string' && path.length > 0 && !existsSync(resolve(chain.cwd, path)))
        .map(path => ({ id: feature.id, path }))),
      excludedSources: document?.excludedSources ?? [],
      sources: this.sourcesForPrompt(chain),
      previous: settled?.mappingReview?.previous ?? null,
    })
    const mappingBefore = settled.mappingReview
    const register = (sessionId) => {
      const now = new Date().toISOString()
      store.update(chain.chainId, (record) => {
        record.sessions.push({ sessionId, role: 'reviewer', mappingReview: round, index: record.sessions.length, joinedAt: now, compactions: 0, parentSessionId: null })
        if (record.mappingReview?.status === 'running' && record.mappingReview.round === round) record.mappingReview = { ...record.mappingReview, sessionId }
      })
      const settledNow = store.readChain(chain.chainId)
      if (settledNow !== undefined) this.remember(settledNow, store)
      this.members.set(sessionId, { chainId: chain.chainId, truthDir: store.truthDir })
      this.misses.delete(sessionId)
    }
    const unregister = (sessionId) => {
      store.update(chain.chainId, (record) => {
        record.sessions = record.sessions.filter(session => session.sessionId !== sessionId)
        if (mappingBefore === undefined) delete record.mappingReview
        else record.mappingReview = mappingBefore
      })
      this.members.delete(sessionId)
    }
    let created
    for (;;) {
      try {
        created = await this.startReviewerSession({
          chain: settled, store, head: this.ctx.get('agents')?.get(chain.currentSessionId), cwd: chain.cwd,
          prompt: text, requestId: `relay-mapping-review-${chain.chainId}-${round}`, label: 'mapping review',
          register, unregister, shouldPrompt: () => stillRunning(), avoidBlockingGoal: true,
        })
        break
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        if (typeof error?.reviewerSessionId === 'string') this.retireFeatureReviewer(store, chain.chainId, error.reviewerSessionId, 'mapping-review-failed')
        if (!/maxConcurrentSessions/.test(reason) || Date.now() >= waitUntil) {
          clearTimeout(timer)
          this.mappingUnopened(chainId, round, `the review session could not be opened: ${reason}`)
          return
        }
        await new Promise(resolve => setTimeout(resolve, this.featureReviewRetryMs ?? FEATURE_REVIEW_RETRY_MS))
        if (!stillRunning()) return
      }
    }
    const sessionId = created.sessionId
    if (created.skipped === true) return
    if (!stillRunning()) {
      this.retireFeatureReviewer(store, chain.chainId, sessionId, 'mapping-review-superseded')
      return
    }
    const reviewer = this.ctx.get('agents')?.get(sessionId)
    if (reviewer !== undefined) {
      // A separate session got its policy before its prompt (startReviewerSession).
      if (created.native) this.applyWorkerPolicy(reviewer, 'reviewer', store, chain.chainId)
      else {
        try {
          this.ctx.get('sessionTitle')?.rename(reviewer.session, sessionTitle('mappingReview', { title: chain.title }))
        } catch {
          /* naming is advisory */
        }
      }
    }
    this.record(store, chain.chainId, { kind: 'mapping-review.started', actor: 'system', detail: { round, sessionId, features: document?.features.length ?? 0, promptChars: text.length } })
  },

  /**
   * GitHub #43: the round's session did not open. The list is not frozen unjudged: the next checkpoint tries again,
   * and only after MAPPING_OPEN_TRIES such rounds is it frozen without the review (what skipMappingReview does).
   * @private
   */
  mappingUnopened(chainId, round, reason) {
    const { chain, store } = this.findChain(chainId)
    if (chain.mappingReview?.status !== 'running' || chain.mappingReview.round !== round) return
    this.noteReviewFault(chainId, 'the mapping review', reason)
    const opens = (chain.mappingReview.opens ?? 0) + 1
    if (opens >= MAPPING_OPEN_TRIES) {
      this.skipMappingReview(chainId, round, `${reason} (${opens} tries)`)
      return
    }
    const at = new Date().toISOString()
    store.update(chain.chainId, (record) => { record.mappingReview = { ...record.mappingReview, status: 'unopened', opens, reason, at } })
    this.mappingRuns.delete(chain.chainId)
    this.record(store, chain.chainId, { kind: 'mapping-review.unopened', actor: 'system', detail: { round, opens, reason: reason.slice(0, 300) } })
    store.appendProgress(chain.chainId, `- [${at}] warning: the mapping review (round ${round}) did not run: ${reason.slice(0, 300)}. The list stays unfrozen; the next checkpoint tries again (${MAPPING_OPEN_TRIES - opens} more before it is frozen without the review).\n`)
    this.statusCache = null
    this.tellMappingOutcome(chain.chainId, false)
  },

  /**
   * After a round ended without holding the list (passed, capped, skipped): freeze it now when it may be, so the head
   * does not wait for another checkpoint. A planning list is frozen by its launch.
   * @private
   * @returns {boolean} whether the list was frozen.
   */
  freezeAfterMapping(chainId, actor) {
    const { chain, store } = this.findChain(chainId)
    if (chain.status === 'planning' || !this.mappingAllowsFreeze(chain, store) || !this.sourcesAllowFreeze(chain, store)) return false
    if (this.defaultsHoldFreeze(chain, store) !== undefined) return false
    if (this.config.requireAcceptance && this.acceptanceLacking(chain, store, undefined).length > 0) return false
    if (this.featuresTooLarge(chain, store, undefined).length > 0) return false
    if (unwalkedPages(store.readFeatures(chainId)?.features ?? []).length > 0) return false
    if (dependencyProblems(store.readFeatures(chainId)?.features ?? []).length > 0) return false
    return this.freezeFeatures(chain, store, actor)
  },

  /**
   * The verdict of a mapping review: one verdict per feature (match, or mismatch / missing with findings) and the
   * source requirements no acceptance reaches. A pass freezes the list (when it still is what was judged); a failure
   * tells the head what to change; the last round's failure lets the freeze go ahead with its findings recorded.
   * @private
   */
  submitMappingReview({ chain, store, entry, verdicts, uncovered, summary }) {
    // The features the reviewer was shown: a list changed meanwhile is judged in the next round.
    const ids = Array.isArray(chain.mappingReview?.ids) ? chain.mappingReview.ids : (store.readFeatures(chain.chainId)?.features ?? []).map(feature => feature.id)
    const given = new Map(verdicts.map(item => [item.id, item]))
    const absent = ids.filter(id => !given.has(id))
    const extra = verdicts.filter(item => !ids.includes(item.id)).map(item => item.id)
    if (absent.length > 0 || extra.length > 0 || given.size !== verdicts.length) {
      throw new RelayError(RELAY_CODES.invalid, `this mapping review judges every feature once: ${absent.length > 0 ? `no verdict for ${absent.slice(0, 20).join(', ')}` : ''}${absent.length > 0 && extra.length > 0 ? '; ' : ''}${extra.length > 0 ? `not features of this chain: ${extra.slice(0, 20).join(', ')}` : ''}${absent.length === 0 && extra.length === 0 ? 'a feature has two verdicts' : ''}`)
    }
    const unexplained = verdicts.filter(item => item.verdict !== 'match' && (typeof item.findings !== 'string' || item.findings.trim().length === 0)).map(item => item.id)
    if (unexplained.length > 0) throw new RelayError(RELAY_CODES.invalid, `a mismatch or missing verdict needs findings: ${unexplained.join(', ')}`)
    const retire = () => {
      this.retireFeatureReviewer(store, chain.chainId, entry.sessionId, 'mapping-review')
      this.statusCache = null
    }
    const state = chain.mappingReview ?? null
    const round = entry.mappingReview
    if (state?.status !== 'running' || state.round !== round) {
      this.record(store, chain.chainId, { kind: 'mapping-review.superseded', actor: entry.sessionId, detail: { round } })
      retire()
      return { chainId: chain.chainId, outcome: 'superseded' }
    }
    const findings = verdicts.filter(item => item.verdict !== 'match').map(item => ({ id: item.id, verdict: item.verdict, findings: item.findings.trim().slice(0, 2000) }))
    const gaps = (Array.isArray(uncovered) ? uncovered : []).filter(item => typeof item === 'string' && item.trim().length > 0).map(item => item.trim().slice(0, 500))
    const at = new Date().toISOString()
    const failures = (state.failures ?? 0) + (findings.length === 0 && gaps.length === 0 ? 0 : 1)
    const status = findings.length === 0 && gaps.length === 0 ? 'passed' : failures >= MAPPING_REVIEW_ROUNDS ? 'capped' : 'failed'
    store.update(chain.chainId, (record) => { record.mappingReview = { ...record.mappingReview, status, failures, findings, uncovered: gaps, summary: String(summary ?? '').trim().slice(0, 1000), at } })
    this.mappingRuns.delete(chain.chainId)
    this.record(store, chain.chainId, { kind: `mapping-review.${status}`, actor: entry.sessionId, detail: { round, findings: findings.map(item => ({ id: item.id, verdict: item.verdict, findings: item.findings.slice(0, 300) })), uncovered: gaps.map(item => item.slice(0, 300)) } })
    const listed = [...findings.map(item => `${item.id} (${item.verdict}): ${item.findings.slice(0, 300)}`), ...gaps.map(item => `uncovered: ${item.slice(0, 300)}`)]
    store.appendProgress(chain.chainId, status === 'passed'
      ? `- [${at}] the mapping review (round ${round}) found every acceptance item up to its source\n`
      : `- [${at}] the mapping review (round ${round}) ${status === 'capped' ? `still found gaps after ${MAPPING_REVIEW_ROUNDS} failed rounds; the list is frozen and the final review checks these first` : 'found acceptance items short of their source'}:\n${listed.map(line => `  - ${line}`).join('\n')}\n`)
    retire()
    // A pass freezes the list it judged (one changed since then waits for the next checkpoint to be judged again); a
    // capped review no longer holds it.
    const frozen = status === 'failed' ? false : this.freezeAfterMapping(chain.chainId, entry.sessionId)
    this.tellMappingOutcome(chain.chainId, frozen)
    // A planning chain whose plan waited only for this review launches by itself (`maybeAutoLaunch`).
    if (status === 'passed' && chain.status === 'planning') void this.maybeAutoLaunch?.(chain.chainId)
    return { chainId: chain.chainId, outcome: status, round, ...(frozen ? { frozen: true } : {}) }
  },

  /** @private Tell the head where the mapping review ended. */
  tellMappingOutcome(chainId, frozen = false) {
    const { chain } = this.findChain(chainId)
    const head = typeof chain.currentSessionId === 'string' ? this.ctx.get('agents')?.get(chain.currentSessionId) : undefined
    try {
      this.notifyAgent(head, renderMappingReviewNotice({ chainId: chain.chainId, state: chain.mappingReview, planning: chain.status === 'planning', frozen }))
    } catch (error) {
      this.warn(`could not tell the head of ${chain.chainId} how the mapping review ended: ${error instanceof Error ? error.message : String(error)}`)
    }
  },

  /**
   * For relay_status and the panel: where the mapping review stands.
   * @param {object|null|undefined} state - the chain's mappingReview.
   * @returns {{ status: string, round: number, findings: number, uncovered: number }|undefined} undefined before any.
   */
  mappingReviewView(state, chainId) {
    if (state == null) return undefined
    // A round marked running that no process runs (Host restarted) is reopened by the next checkpoint / relay_propose.
    if (state.status === 'running' && chainId !== undefined && !this.mappingRuns.has(chainId)) {
      return { status: 'interrupted', round: state.round, findings: 0, uncovered: 0, reason: 'Host restarted during the review; the next relay_checkpoint (relay_propose in a cluster plan) runs it again' }
    }
    return {
      status: state.status,
      round: state.round,
      findings: state.findings?.length ?? 0,
      uncovered: state.uncovered?.length ?? 0,
      ...(state.reason ? { reason: state.reason } : {}),
      // GitHub #33: a failed round is not run again on the same content, which said nothing to the head.
      ...(state.status === 'unopened' ? { next: `its session did not open (${state.opens ?? 1} of ${MAPPING_OPEN_TRIES} tries); the list stays unfrozen and the next relay_checkpoint (relay_propose in a cluster plan) tries again` } : {}),
      ...(state.status === 'failed' ? { next: 'change what it named (acceptance items, files, or the "## Code map" in PLAN.md) and checkpoint again (relay_propose in a cluster plan); the same content is not judged again' } : {}),
    }
  },
}
