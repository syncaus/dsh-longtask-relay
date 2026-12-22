/**
 * #116 6.5: DSH-native bridge for the head answering its workers' tool approvals.
 *
 * DSH's `approval/request` is a waterfall of one-shot answerers (`allowed-once` / `rejected` /
 * `cancelled` / `unavailable`). With `headApprovesWorkers` on, a worker's pending request is also
 * told to its chain head as a `<relay_worker_approval>` message; the head answers with
 * relay_control action=approve|deny. The human path (Feishu card, or DSH's own approval UI) stays
 * in the race and answers as before, whichever comes first.
 */
import { randomUUID } from 'node:crypto'
import { relayMessage } from './engine.js'

const HUMAN_ONLY_TOOLS = ['AskUserQuestion', 'CodexQuestion', 'CodexLaunch', 'CodexPlan']

/** Tool arguments of the pending call, when the session snapshot still holds them. */
function toolArguments(request) {
  try {
    const session = request?.agent?.session
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'tool/call') continue
      if (request.callId !== undefined && event.data?.callId !== request.callId) continue
      return String(event.data?.arguments ?? '')
    }
  } catch {
    /* arguments are optional */
  }
  return ''
}

/** Per-request offers of head approval, kept on the engine so both approval listeners share them. */
function offerState(engine) {
  if (engine.headApprovalOffers === undefined) engine.headApprovalOffers = new WeakMap()
  if (engine.headApprovals === undefined) engine.headApprovals = new Map()
  if (engine.workerApprovals === undefined) {
    engine.workerApprovals = {
      pending: () => [...engine.headApprovals.values()].map(offer => offer.entry),
      decide: (id, allow, message) => {
        const offer = engine.headApprovals.get(id)
        if (offer === undefined || offer.decided) return false
        offer.decided = true
        engine.headApprovals.delete(id)
        offer.resolve(allow === true ? 'allowed-once' : 'rejected')
        if (allow !== true && typeof message === 'string' && message.length > 0) {
          try {
            engine.ctx.get('agents')?.get(offer.entry.relayId)?.followup(relayMessage(`<relay_head_denied>\nThe chain's head refused this tool call: ${message}\n</relay_head_denied>`))
          } catch (error) {
            engine.warn(`could not tell worker ${offer.entry.relayId} why its tool call was refused: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        return true
      },
    }
  }
  return { offers: engine.headApprovalOffers, pending: engine.headApprovals }
}

/**
 * Wrap a worker's approval request with head approval.
 * @param {object} ctx - plugin context.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {object} request - DSH ApprovalRequestEvent.
 * @param {() => Promise<string>} human - the human answerer path (Feishu card and/or next()).
 * @returns {Promise<string>} the approval outcome.
 */
export function handleApprovalRequest(ctx, engine, request, human) {
  const decideHuman = typeof human === 'function' ? human : () => Promise.resolve('unavailable')
  if (engine.config.headApprovesWorkers !== true) return decideHuman()
  if (HUMAN_ONLY_TOOLS.includes(request?.toolName)) return decideHuman()
  const session = request?.agent?.session
  if (session === undefined) return decideHuman()
  let membership
  try { membership = engine.locate(session) } catch { membership = undefined }
  if (membership === undefined) return decideHuman()
  const { chain, store } = membership
  const owner = chain.sessions.find(entry => entry.sessionId === session.id)
  if (owner === undefined || owner.role === 'reviewer' || !engine.isWorker(owner)) return decideHuman()
  const { offers, pending } = offerState(engine)
  let offer = offers.get(request)
  if (offer === undefined) {
    const id = `ap-${randomUUID().slice(0, 8)}`
    const entry = {
      id,
      relayId: session.id,
      purpose: 'worker',
      tool: String(request.toolName ?? ''),
      ...(typeof request.displayReason?.zh === 'string' && request.displayReason.zh.length > 0 ? { title: request.displayReason.zh } : {}),
      ...(typeof request.reason === 'string' && request.reason.length > 0 ? { description: request.reason } : {}),
      input: toolArguments(request),
    }
    const told = engine.tellHeadOfApproval(entry)
    if (!told) return decideHuman()
    offer = { id, entry, decided: false, resolve: undefined }
    offer.promise = new Promise(resolve => { offer.resolve = resolve })
    offer.cleanup = () => {
      if (offer.decided) return
      offer.decided = true
      pending.delete(id)
    }
    pending.set(id, offer)
    offers.set(request, offer)
    if (request.signal !== undefined) request.signal.addEventListener('abort', offer.cleanup, { once: true })
    try {
      store.statusCache = null
    } catch { /* status cache is optional */ }
  }
  // An unavailable human answerer (no card, no native UI watching) must not defeat head approval.
  const humanOutcome = Promise.resolve().then(decideHuman).then(outcome => (outcome === 'unavailable' ? new Promise(() => {}) : outcome))
  return Promise.race([offer.promise, humanOutcome]).finally(() => {
    offer.cleanup()
    offers.delete(request)
    try { store.statusCache = null } catch { /* status cache is optional */ }
  })
}
