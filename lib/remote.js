/**
 * Host Remote namespace `relay`.
 *
 * The profile cannot import the Typert protocol package, so the binding and
 * the method marker are written by hand. The Gateway's source fallback reads
 * parameter names from the method signature, which is why every method here
 * takes plain identifiers and never a destructured object.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { assertWritable } from './fence.js'
import { dirname, join } from 'node:path'
import { RelayError } from './chain-store.js'
import { relayHome } from './home.js'
import { resolveConfig } from './config.js'
import { applyPluginUpdate, checkPluginUpdate } from './update.js'

/**
 * Append one host-level audit record for an action that belongs to no chain.
 * Failure is advisory: an audit gap must not block the action itself.
 * @param {{ kind: string, actor?: string, detail?: object }} event - what happened.
 */
function appendHostAudit(event, home = relayHome()) {
  const file = join(home, 'audit.jsonl')
  try {
    assertWritable(file)
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
  } catch {
    /* the caller already succeeded; the log is best-effort */
  }
}

/** Descriptor key the Gateway reads from the service prototype. */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/** Methods served through `/api/rpc` (`relay/<method>`); the panel calls them. */
/** GitHub #75: settings that are or may carry credentials (GitHub #36: a webhook URL carries a token; a notify command often does too): read back as SECRET_SET, never as their value. */
export const SECRET_KEYS = ['feishuAppSecret', 'notifyWebhook', 'notifyCommand']
export const SECRET_SET = '(set)'
const masked = config => Object.fromEntries(Object.entries(config).map(([key, value]) => [key, SECRET_KEYS.includes(key) && typeof value === 'string' && value !== '' ? SECRET_SET : value]))

export const METHODS = [
  'listChains', 'listDeleted', 'chainDetail', 'chainAudit', 'chainDoc', 'sessionView', 'setPaused', 'handoffNow', 'launchCluster', 'mergeGroup', 'groupCandidate', 'relaunchGroup', 'previewCluster', 'finishChain', 'deleteChain', 'restoreChain', 'purgeChain', 'acceptCoverage', 'acceptCoverageMany', 'raiseHandoffLimit', 'clearBlocker', 'answerBlocker', 'reclaimWorker', 'continueWorker', 'recall', 'getConfig', 'saveConfig',
  'resolveTamper', 'confirmSources', 'confirmNoBaseline', 'approveCommands', 'decideVerifyProposal', 'decideVerifyProposals', 'approveVerifyProposals', 'decideSourceRelease', 'sayToSession', 'decideReviewDispute', 'decideRulings', 'reportProblem', 'decideProjectDefaults', 'decideOriginGaps', 'setVerify', 'waiveVerifyFull', 'setStandingRulings', 'acceptChain', 'rejectChain', 'restartReview', 'checkUpdate', 'applyUpdate', 'dismissWriteFault',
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
  }

  /** Every live chain this Host knows about. */
  listChains() {
    return { chains: this.engine.status() }
  }

  /** Chains moved to their workspace's trash that can still be restored. */
  listDeleted() {
    return { chains: this.engine.listDeleted() }
  }

  /**
   * Full detail of one chain.
   * @param {string} chainId - chain identity.
   * @returns {object} detail.
   */
  chainDetail(chainId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    // H15: shown here, refused on action, when another DSH on this computer drives the chain.
    const holder = this.engine.claims?.holderElsewhere(chainId)
    return { ...this.engine.detail(chainId), scopedBlockerClear: true, drivenElsewhere: holder === undefined ? null : { pid: holder.pid } }
  }

  /**
   * One session's place in its chain: parent, children, and owned features.
   * @param {string} sessionId - session to describe.
   * @returns {object} view; `{ chain: null }` when the session is not in a chain.
   */
  sessionView(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new RelayError('invalid', 'sessionId is required')
    }
    return this.engine.sessionView(sessionId) ?? { chain: null }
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
   * @returns {object} the decision.
   */
  resolveTamper(chainId, action, reason) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (action !== 'restore' && action !== 'adopt') {
      throw new RelayError('invalid', 'action must be restore or adopt')
    }
    if (reason !== undefined && reason !== null && typeof reason !== 'string') {
      throw new RelayError('invalid', 'reason must be a string')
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
   */
  decideRulings(chainId, ids, confirm, note, by) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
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
   * K36: send a delegated worker its continue prompt now.
   * @param {string} chainId - chain identity.
   * @param {string} sessionId - worker session.
   * @returns {object} whether it was sent, and why not.
   */
  continueWorker(chainId, sessionId) {
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new RelayError('invalid', 'chainId is required')
    }
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new RelayError('invalid', 'sessionId is required')
    }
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
   * The Loader reconciles the row, so the plugin reloads with the new values.
   * @param {object} config - complete configuration.
   * @returns {Promise<object>} the accepted configuration.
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
    const resolved = resolveConfig({ ...this.defaults, ...config, ...kept })
    const previousRevision = this.configRevision
    this.configRevision = randomUUID()
    try {
      await editor.edit(entry, () => ({ ...resolved }))
    } catch (error) {
      this.configRevision = previousRevision
      throw error
    }
    // Credentials stay in config.json only: the audit says that one is set, not what it is (GitHub #36: a webhook URL carries a token).
    appendHostAudit({ kind: 'config.saved', actor: 'host', detail: { config: masked(resolved) } }, this.home)
    return { config: masked(resolved), revision: this.configRevision }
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

/** Methods that only read a chain, or that act on the Host rather than one chain. */
const NOT_CHAIN_WRITES = new Set(['listChains', 'listDeleted', 'chainDetail', 'chainAudit', 'chainDoc', 'sessionView', 'previewCluster', 'recall', 'getConfig', 'saveConfig', 'checkUpdate', 'applyUpdate'])
// Review of 1.15.0 (H15): a panel action on a chain another DSH on this computer drives says so instead of acting.
for (const method of METHODS.filter(name => !NOT_CHAIN_WRITES.has(name))) {
  const original = RelayRemote.prototype[method]
  RelayRemote.prototype[method] = original.constructor.name === 'AsyncFunction'
    ? async function (chainId, ...rest) { this.engine.assertChainHere(chainId); return original.call(this, chainId, ...rest) }
    : function (chainId, ...rest) { this.engine.assertChainHere(chainId); return original.call(this, chainId, ...rest) }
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
  Object.defineProperty(service, 'typertRemote', {
    configurable: true,
    value: Object.freeze({ service, serviceKey: 'relay', namespace: 'relay' }),
  })
  ctx.provide('relay', service)
}
