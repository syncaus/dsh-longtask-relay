/**
 * #116 6.5, H14: DSH-native bridge for relay sessions' tool approvals.
 *
 * DSH's `approval/request` is a waterfall of one-shot answerers (`allowed-once` / `rejected` /
 * `cancelled` / `unavailable`). For a relay session every answerer that can take the request waits
 * at once and the first answer counts: the Feishu card (lib/feishu-service.js), the chain head (with
 * `headApprovesWorkers` on, told as a `<relay_worker_approval>` message and answering with
 * relay_control action=approve|deny) and the rest of the waterfall, `next()`, which ends in DSH's own
 * approval card in the web UI. Each answerer has its own AbortController; when one answers the
 * others are aborted with an {@link ApprovalSettled} reason, so the Feishu card says who answered
 * and the web card is taken back. An answerer that cannot answer (no Feishu connection, no web
 * client, a head that did not answer in time) drops out; when all drop out the request is
 * `unavailable`, never a promise that does not end.
 *
 * `next()` takes no arguments (cordis waterfall: the rest of the chain is called with the request
 * object the waterfall started with), so the only way to give the rest of the chain a signal of its
 * own is to put it on that request object: `request.signal` becomes AbortSignal.any of the old
 * signal and the answerer's own. DSH's gateway reads that signal when it forwards the request to the
 * web client and withdraws the card when it aborts.
 */
import { randomUUID } from 'node:crypto'
import { relayMessage } from './engine.js'

/** What only a human answers: DSH asks questions through user-questions (dsh-tool-ask-user), never through approval/request. */
export const HUMAN_ONLY_TOOLS = ['ask_user_question', 'exit_plan_mode']

/** How long the head has to answer before it drops out of the race (the Feishu card waits as long). */
export const HEAD_APPROVAL_TIMEOUT_MS = 15 * 60_000

/** The abort reason the losing answerers get: who answered, and what. */
export class ApprovalSettled extends Error {
  /**
   * @param {string} by - 'head', 'feishu', 'web', 'cancelled' (the request itself ended) or 'none' (nobody could answer).
   * @param {string} outcome - the outcome that counted.
   */
  constructor(by, outcome) {
    super(`approval settled by ${by}: ${outcome}`)
    this.name = 'ApprovalSettled'
    this.by = by
    this.outcome = outcome
  }
}

/** Who answered each request (set by the innermost race whose answerer won; read by the outer one). */
// A registered symbol on the request itself: another copy of this module in the same waterfall (a test driver's) reads it too.
const SETTLED_BY = Symbol.for('longtask-relay.approval.settledBy')
const settledBy = {
  get: request => request?.[SETTLED_BY],
  set: (request, by) => { try { Object.defineProperty(request, SETTLED_BY, { value: by, configurable: true }) } catch { /* a frozen request: the outer card says "web" */ } },
}

/** The outcome in words, for a card that lost the race. */
export function settledText(reason) {
  if (reason?.name !== 'ApprovalSettled') return '已取消'
  if (reason.by === 'cancelled') return '已取消（这次调用已经结束）'
  if (reason.by === 'none') return '没有人能处理（飞书、网页、链头都不可用），按不可用结束，未授权'
  const what = reason.outcome === 'allowed-once' ? '允许本次' : reason.outcome === 'rejected' ? '拒绝' : '取消'
  const who = reason.by === 'head' ? '链头' : reason.by === 'feishu' ? '飞书' : '网页（DSH 会话里的审批卡）'
  return `已由${who}处理：${what}`
}

/**
 * Give the rest of the waterfall a signal of its own on the shared request object.
 * @returns {boolean} whether the request now carries it.
 */
function attachSignal(request, signal) {
  const combined = request.signal === undefined ? signal : AbortSignal.any([request.signal, signal])
  try {
    request.signal = combined
    if (request.signal === combined) return true
  } catch { /* a frozen or getter-only request */ }
  try {
    Object.defineProperty(request, 'signal', { value: combined, configurable: true, enumerable: true, writable: true })
    return request.signal === combined
  } catch {
    return false
  }
}

/**
 * Run answerers at once; the first decision counts and the others are aborted.
 * @param {object} engine - relay engine (for warnings).
 * @param {object} request - DSH ApprovalRequestEvent.
 * @param {Array<{ by: string, run: (signal: AbortSignal) => Promise<string|undefined>|string|undefined }>} parties -
 *   each resolves to an outcome, or to undefined / 'unavailable' when it cannot answer.
 * @returns {Promise<string>} the outcome.
 */
export function raceApproval(engine, request, parties) {
  const outer = request?.signal
  if (outer?.aborted) return Promise.resolve('cancelled')
  return new Promise((resolve) => {
    let done = false
    let left = parties.length
    const controllers = parties.map(() => new AbortController())
    const settle = (outcome, winner) => {
      if (done) return
      done = true
      outer?.removeEventListener('abort', onOuterAbort)
      const by = winner === null ? 'cancelled' : winner.by === 'none' ? 'none' : (winner.by === 'next' ? (settledBy.get(request) ?? 'web') : winner.by)
      if (winner !== null && winner.by !== 'next') settledBy.set(request, winner.by)
      parties.forEach((party, index) => {
        if (party !== winner) controllers[index].abort(new ApprovalSettled(by, outcome))
      })
      resolve(outcome)
    }
    const onOuterAbort = () => settle('cancelled', null)
    outer?.addEventListener('abort', onOuterAbort, { once: true })
    if (left === 0) {
      settle('unavailable', { by: 'none' })
      return
    }
    parties.forEach((party, index) => {
      const signal = controllers[index].signal
      Promise.resolve().then(() => party.run(signal)).then((outcome) => {
        if (done) return
        if (outcome !== undefined && outcome !== 'unavailable') {
          settle(outcome, party)
          return
        }
        left -= 1
        if (left === 0) settle('unavailable', { by: 'none' })
      }, (error) => {
        if (done) return
        engine?.warn?.(`approval answerer ${party.by} failed: ${error instanceof Error ? error.message : String(error)}`)
        left -= 1
        if (left === 0) settle('unavailable', { by: 'none' })
      })
    })
  })
}

/**
 * The rest of the waterfall as an answerer with its own signal.
 * @returns {{ by: 'next', run: (signal: AbortSignal) => Promise<string> }}
 */
export function nextParty(engine, request, next) {
  return {
    by: 'next',
    run: (signal) => {
      if (!attachSignal(request, signal)) engine?.warn?.('could not give the approval request a signal of its own: the web card is not taken back when another answer comes first')
      return next()
    },
  }
}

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

/** Per-request offers of head approval, kept on the engine. */
function offerState(engine) {
  if (engine.headApprovalOffers === undefined) engine.headApprovalOffers = new WeakMap()
  if (engine.headApprovals === undefined) engine.headApprovals = new Map()
  if (engine.workerApprovals === undefined) {
    engine.workerApprovals = {
      pending: () => [...engine.headApprovals.values()].map(offer => offer.entry),
      // The head's own entry into the race: its answer settles the request and takes back the other answerers' cards.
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
 * The head as an answerer for a worker's request, or null when the head does not answer it.
 * @returns {{ by: 'head', run: (signal: AbortSignal) => Promise<string|undefined> }|null}
 */
function headParty(engine, request, membership) {
  if (engine.config.headApprovesWorkers !== true) return null
  if (HUMAN_ONLY_TOOLS.includes(request?.toolName)) return null
  const session = request.agent.session
  const { chain, store } = membership
  const owner = chain.sessions.find(entry => entry.sessionId === session.id)
  if (owner === undefined || owner.role === 'reviewer' || !engine.isWorker(owner)) return null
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
    if (!engine.tellHeadOfApproval(entry)) return null
    offer = { id, entry, decided: false, resolve: undefined }
    offer.promise = new Promise(resolve => { offer.resolve = resolve })
    offer.cleanup = () => {
      if (offer.decided) return
      offer.decided = true
      pending.delete(id)
      offer.resolve(undefined)
    }
    pending.set(id, offer)
    offers.set(request, offer)
    try { store.statusCache = null } catch { /* status cache is optional */ }
  }
  return {
    by: 'head',
    run: (signal) => {
      const timer = setTimeout(offer.cleanup, HEAD_APPROVAL_TIMEOUT_MS)
      timer.unref?.()
      signal.addEventListener('abort', offer.cleanup, { once: true })
      return offer.promise.finally(() => {
        clearTimeout(timer)
        offers.delete(request)
        try { store.statusCache = null } catch { /* status cache is optional */ }
      })
    },
  }
}

/**
 * Answer a relay session's approval request with every answerer that can take it, first answer first.
 * @param {object} ctx - plugin context.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {object} request - DSH ApprovalRequestEvent.
 * @param {() => Promise<string>} next - the rest of the waterfall (ends in DSH's web approval card).
 * @param {{ remote?: (request: object, signal: AbortSignal) => Promise<string|undefined> }} [options] -
 *   `remote` is the Feishu card (the sidecar's layer); without it this layer offers the head.
 * @returns {Promise<string>} the approval outcome.
 */
export function handleApprovalRequest(ctx, engine, request, next, { remote } = {}) {
  const rest = typeof next === 'function' ? next : () => Promise.resolve('unavailable')
  const session = request?.agent?.session
  if (session === undefined) return rest()
  let membership
  try { membership = engine.locate(session) } catch { membership = undefined }
  if (membership === undefined) return rest()
  const parties = []
  if (typeof remote === 'function') parties.push({ by: 'feishu', run: signal => remote(request, signal) })
  else {
    const head = headParty(engine, request, membership)
    if (head !== null) parties.push(head)
  }
  if (parties.length === 0) return rest()
  parties.push(nextParty(engine, request, rest))
  return raceApproval(engine, request, parties)
}
