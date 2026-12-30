/**
 * DSH #8 Q1: the model the independent reviews run on (`reviewModel`), when it is not the head's. A reviewer on another
 * model sees what the model that wrote the code does not. A model that cannot be used never stops a chain: the review
 * runs on the head's model and a person is told.
 */
import { parseModelChoice } from './config.js'

/** After the chosen model failed, how long reviews run on the head's model before it is tried again. */
const REVIEW_MODEL_RETRY_MS = 60 * 60_000
/** How long the Host may take to say whether it has the model. */
const REVIEW_MODEL_CHECK_MS = 30_000

/** Whether a reviewer's turn or activation ended because its model request failed (not aborted, not merely silent). */
const modelFailed = reason => reason?.kind === 'error' || reason?.stopReason === 'error'

export const reviewModelMethods = {
  /**
   * The model a review opened now runs on.
   * @param {object} chain - chain record.
   * @param {object} store - its store.
   * @returns {Promise<{ provider: string, model: string, reasoningEffort?: string }|undefined>} undefined: the head's.
   */
  async reviewModelFor(chain, store) {
    const setting = String(this.config.reviewModel ?? '').trim()
    const choice = parseModelChoice(setting)
    if (choice === undefined) return undefined
    const fault = store.readChain(chain.chainId)?.reviewModelFault
    if (fault?.model === setting && Date.now() - Date.parse(fault.at) < REVIEW_MODEL_RETRY_MS) return undefined
    const llm = this.ctx.get('llm')
    if (typeof llm?.resolveCallConfig !== 'function') return choice
    try {
      await llm.resolveCallConfig(choice, AbortSignal.timeout(REVIEW_MODEL_CHECK_MS))
      return choice
    } catch (error) {
      this.noteReviewModelFault(chain.chainId, setting, error instanceof Error ? error.message : String(error))
      return undefined
    }
  },

  /**
   * DSH #8 Q2: put the walk through a delivery on the model chosen for reviews, before its first request; without one,
   * or when the Host does not have it, the walk runs on the Host's default model.
   * @param {string} chainId - the finished chain.
   * @param {string} sessionId - the walk's session.
   * @returns {Promise<string|undefined>} the chosen model, when it could not be used.
   */
  async applyWalkModel(chainId, sessionId) {
    const { chain, store } = this.findChain(chainId)
    const chosen = await this.reviewModelFor(chain, store)
    if (chosen === undefined) return String(this.config.reviewModel ?? '').trim() || undefined
    this.inheritModel(chain, store, { id: 'reviewModel', model: { current: () => chosen } }, this.ctx.get('agents')?.get(sessionId))
    return undefined
  },

  /**
   * Remember that the chosen model could not be used, for the to-do and for the reviews that follow.
   * @param {string} chainId - chain identity.
   * @param {string} model - the setting's value.
   * @param {string} reason - what the Host said.
   */
  noteReviewModelFault(chainId, model, reason) {
    try {
      const { store } = this.findChain(chainId)
      const said = String(reason).slice(0, 300)
      store.update(chainId, (record) => { record.reviewModelFault = { model, reason: said, at: new Date().toISOString() } })
      this.record(store, chainId, { kind: 'review.model-fallback', actor: 'system', detail: { model, reason: said } })
      this.statusCache = null
    } catch { /* the chain is gone */ }
  },

  /**
   * The fault to show: only while the setting still names that model, and until a person dismissed it.
   * @param {object|undefined} chain - chain record.
   * @returns {object|null}
   */
  liveReviewModelFault(chain) {
    const fault = chain?.reviewModelFault ?? null
    if (fault === null || fault.dismissedAt != null || fault.model !== String(this.config.reviewModel ?? '').trim()) return null
    return fault
  },

  /**
   * A person saw that the chosen model could not be used.
   * @param {{ chainId: string }} input - chain.
   * @returns {{ ok: true, dismissed: boolean }}
   */
  dismissReviewModelFault({ chainId }) {
    const { store } = this.findChain(chainId)
    let dismissed = false
    store.update(chainId, (record) => {
      if (record.reviewModelFault == null || record.reviewModelFault.dismissedAt != null) return
      record.reviewModelFault.dismissedAt = new Date().toISOString()
      dismissed = true
    })
    this.statusCache = null
    return { ok: true, dismissed }
  },

  /** A reviewer on the chosen model answered: it works. */
  reviewModelAnswered(chain, store, entry) {
    if (typeof entry?.reviewModel !== 'string' || chain.reviewModelFault == null) return
    store.update(chain.chainId, (record) => { record.reviewModelFault = null })
    this.statusCache = null
  },

  /**
   * A reviewer on the chosen model whose request failed: its review is opened again at once on the head's model, rather
   * than waited for until its time is up. A reviewer on the head's model is left to what happened before.
   * @param {string} sessionId - the reviewer's session.
   * @param {object|string|undefined} reason - why it ended.
   * @returns {boolean} whether its review was opened again.
   */
  reviewModelStopped(sessionId, reason) {
    if (!modelFailed(reason)) return false
    const open = this.openReviewerEntry(sessionId)
    if (typeof open?.entry.reviewModel !== 'string') return false
    const { chain, store, entry, kind, detail } = open
    // The provider's own words may carry a piece of a key, and a to-do goes out to Feishu: the code only.
    const said = `the model request failed${typeof reason.error?.code === 'string' ? ` (${reason.error.code})` : ''}`
    this.noteReviewModelFault(chain.chainId, entry.reviewModel, said)
    if (kind === 'feature') {
      this.retireFeatureReviewer(store, chain.chainId, sessionId, 'review-model-failed')
      this.featureReviewWaits.get(sessionId)?.()
      void this.queueFeatureReview(chain.chainId, entry.featureReview, typeof entry.reviewPassedIn === 'string' ? { passedIn: entry.reviewPassedIn } : {})
      return true
    }
    if (kind === 'mapping') {
      this.retireFeatureReviewer(store, chain.chainId, sessionId, 'review-model-failed')
      this.mappingUnopened(chain.chainId, detail.mappingRound, `the reviewer stopped: ${said}`)
      return true
    }
    this.failSplitReview(store, chain.chainId, chain.review.sessionId, `the review session stopped: ${said}`, sessionId)
    void this.restartReview({ chainId: chain.chainId, by: 'system' }).catch(error => this.warn(`could not run the review of ${chain.chainId} again: ${error instanceof Error ? error.message : String(error)}`))
    return true
  },
}
