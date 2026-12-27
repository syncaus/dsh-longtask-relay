/**
 * Feishu sidecar backend: waiting-item cards and remote DSH tool authorization.
 *
 * The sidecar shares one long connection with the relay panel's inbox watch.
 * A DSH `approval/request` for a relay session becomes an interactive card;
 * only an open_id in `feishuApprovers` may press it, and only the current card
 * snapshot is accepted. A grant is `allowed-once`; cancellation, timeout,
 * missing connection, or disposal settle fail-closed.
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createFeishu } from './feishu.js'
import { createInboxWatch, inboxScan } from './inbox.js'
import { actOnCard } from './feishu-actions.js'
import { createPeerMail } from './peer-mail.js'
import { settledText } from './head-approval.js'

const SCAN_MS = 15_000
export const APPROVAL_TIMEOUT_MS = 15 * 60_000

/** Redact common credentials before a tool call's arguments leave the machine. */
function maskSecrets(text) {
  return String(text ?? '')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/([?&](?:token|key|secret|access_token|password)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/\b(?:sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/g, '[redacted]')
    .replace(/("(?:password|passwd|secret|token|api[_-]?key|authorization)"\s*:\s*")[^"]*(")/gi, '$1[redacted]$2')
}

export function approvalConfigured(config) {
  const value = config ?? {}
  const approvers = String(value.feishuApprovers ?? '').split(/[\s,，]+/).map(entry => entry.trim()).filter(Boolean)
  return value.feishuEnabled !== false
    && String(value.feishuAppId ?? '').trim() !== ''
    && String(value.feishuAppSecret ?? '').trim() !== ''
    && approvers.length > 0
}

/** Whether this DSH could open the Feishu connection: what the duty of carding needs (P35). */
function connectionConfigured(config) {
  const value = config ?? {}
  return value.feishuEnabled !== false && String(value.feishuAppId ?? '').trim() !== '' && String(value.feishuAppSecret ?? '').trim() !== ''
}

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
    /* arguments are optional; the tool name and reason still identify the request */
  }
  return ''
}

function approvalItem(membership, request) {
  const key = `approval:${randomUUID()}`
  const chain = membership.chain
  const title = `远程授权 · ${chain.title ?? chain.chainId}`
  const sessionId = request.agent?.session?.id ?? request.agent?.id ?? 'unknown'
  const reason = typeof request.displayReason === 'object' && request.displayReason !== null
    ? request.displayReason.zh ?? request.displayReason.en ?? ''
    : ''
  const why = String(reason || request.reason || '').trim()
  const args = toolArguments(request)
  const masked = maskSecrets(args)
  // H14: a card that cannot show the whole call cannot allow it: it is allowed where it is read whole (the web card).
  const truncated = masked.length > 1800
  const shown = truncated ? `${masked.slice(0, 1800)}…（已截断）` : masked
  const text = [
    `链 ${chain.title ?? chain.chainId} 的会话 ${sessionId} 请求授权`,
    `工具：${request.toolName ?? '未知工具'}${request.callId === undefined ? '' : `（调用 ${request.callId}）`}`,
    `原因：${why || '未说明'}`,
    ...(shown === '' ? [] : [`参数：\n${shown}`]),
    ...(truncated ? ['参数太长，这里只显示了前 1800 字，所以这张卡不能允许：去网页（DSH 会话里的审批卡）看全文后在那里允许；这里只能拒绝'] : []),
  ].join('\n')
  return {
    key,
    chainId: chain.chainId,
    title,
    text,
    action: { type: 'approval', id: key, toolName: request.toolName ?? '', ...(request.callId === undefined ? {} : { callId: request.callId }), ...(truncated ? { truncated: true } : {}) },
  }
}

/**
 * Start the Feishu sidecar. Returns an object with `dispose()` and `authorize(request)`.
 * The bridge runs even while unconfigured (a saved config or a later re-enable
 * is picked up by its tick); `authorize` returns undefined when Feishu cannot
 * answer, so the caller can delegate to DSH's native approval UI with `next()`.
 * @param {object} ctx - plugin context.
 * @param {import('./engine.js').RelayEngine} engine - relay engine.
 * @param {import('./remote.js').RelayRemote} remote - relay Remote operations.
 * @param {string} home - relay host home.
 * @param {{ loadSdk?: Function, claimRetryFirstMs?: number, claimRetryMaxMs?: number }} [deps] - optional SDK loader and duty retry pace for tests.
 * @returns {{ authorize: (request: object) => Promise<string|undefined>, sync: () => Promise<void>, ready: () => boolean, dispose: () => void }}
 */
export function startFeishuWatch(ctx, engine, remote, home, { loadSdk, claimRetryFirstMs = 5_000, claimRetryMaxMs = 5 * 60_000 } = {}) {
  const oldNotice = engine.onNotice
  const host = createHash('sha256').update(resolve(home)).digest('hex').slice(0, 12)
  const stateDir = join(home, 'feishu')
  try { mkdirSync(stateDir, { recursive: true }) } catch { /* the watch warns when it cannot write */ }
  const audit = event => {
    try {
      appendFileSync(join(home, 'audit.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
    } catch { /* best effort */ }
  }
  let disposed = false
  let timer
  const pendingApprovals = new Map()
  // Review of 1.15.0 (H15, V06c): of the DSH processes on one computer's data, the one holding this duty runs the
  // Feishu connection and its cards, so each card goes out once and every press reaches it. A press on a chain another
  // DSH drives, and an approval a session of that DSH asks for, travel between them as mail (lib/peer-mail.js).
  const claims = engine.claims
  const duty = `feishu-${host}`
  let onDuty = false
  /** Whether this relayd believes the duty claim file names it (release may still be owed after a failed write). */
  let claimed = false
  let dutyRetry
  let dutyFailures = 0
  let lastDutyWarning
  const dutyFailed = (error) => {
    dutyFailures += 1
    const reason = `feishu: could not update the Feishu duty claim: ${error instanceof Error ? error.message : String(error)}`
    const delay = Math.min(claimRetryFirstMs * 2 ** (dutyFailures - 1), claimRetryMaxMs)
    // The same failure scanned again and again is warned once; a new one is said again.
    if (reason !== lastDutyWarning) {
      lastDutyWarning = reason
      engine.warn(`${reason} (attempt ${dutyFailures}; trying again in ${Math.round(delay / 1000 * 10) / 10} s)`)
    }
    if (dutyRetry !== undefined) clearTimeout(dutyRetry)
    dutyRetry = setTimeout(() => { dutyRetry = undefined; tick() }, delay)
    dutyRetry.unref?.()
  }
  const dutySettled = () => {
    if (dutyRetry !== undefined) {
      clearTimeout(dutyRetry)
      dutyRetry = undefined
    }
    dutyFailures = 0
    lastDutyWarning = undefined
  }
  // P35: only a DSH whose Feishu app is set takes the duty, and one whose Feishu is turned off gives it up.
  const takeDuty = () => {
    if (disposed) return false
    if (!connectionConfigured(engine.config)) {
      if (claimed) {
        try {
          claims.release(duty)
          claimed = false
        } catch (error) {
          // The connection still goes off at once; releasing the claim is tried again with backoff.
          onDuty = false
          dutyFailed(error)
          return false
        }
      }
      dutySettled()
      onDuty = false
      return false
    }
    let held
    try {
      held = claims.claim(duty)
    } catch (error) {
      // A write failure (read-only home, full disk) is a warning and a later retry, never an exception out of the timer.
      dutyFailed(error)
      return onDuty
    }
    dutySettled()
    claimed = held
    onDuty = held
    return onDuty
  }
  const mail = createPeerMail({ dir: join(home, 'mail'), instance: claims.instance, handle: body => answerPeer(body), warn: message => engine.warn(message) })
  let inbox = null
  const theInbox = () => (inbox ??= createInboxWatch(inboxOptions))
  const scheduleSoon = () => {
    if (disposed || !onDuty || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      if (disposed) return
      try { theInbox().run() } catch (error) { engine.warn(`feishu inbox failed: ${error instanceof Error ? error.message : String(error)}`) }
    }, 1200)
    timer.unref?.()
  }
  const scan = () => {
    const chains = engine.status()
    const titleOf = new Map(chains.map(chain => [chain.chainId, chain.title ?? '接力']))
    // H15: the head of a chain another DSH drives runs there; a said sentence is carried to it.
    const sayElsewhere = new Set(chains.filter(chain => claims.holderElsewhere(chain.chainId) !== undefined).map(chain => chain.currentSessionId))
    return inboxScan(engine, { chains, sayElsewhere: relayId => sayElsewhere.has(relayId) }).map(item => ({ ...item, title: titleOf.get(item.chainId) ?? '接力' }))
  }
  const feishu = createFeishu({
    config: () => (onDuty ? engine.config : { ...engine.config, feishuEnabled: false }),
    host,
    ...(loadSdk === undefined ? {} : { loadSdk }),
    current: key => {
      const approval = pendingApprovals.get(key)
      if (approval !== undefined) return approval.item
      theInbox().run()
      return theInbox().items().get(key)
    },
    // A pressed card whose key is gone may be the older card for a list that
    // changed. Offer the single replacement item of the same kind on that chain.
    latest: key => {
      theInbox().run()
      const [kind, chainId] = String(key).split(':')
      // 0.2.143: every proposed-command list (one, or several on one card) is the kind `verify-proposal`; an older DSH card used `verify-proposals`.
      const wanted = kind === 'verify-proposals' ? 'verify-proposal' : kind
      return [...theInbox().items().values()].filter(item => item.kind === wanted && item.chainId === chainId)
    },
    scanned: () => (inbox?.scanned() ?? false) || pendingApprovals.size > 0,
    act: async (item, act, extra) => {
      if (item.action?.type === 'approval') return pressApproval(item, act, extra)
      // H15: the DSH that drives the chain does what the press asks.
      const holder = claims.holderElsewhere(item.chainId)
      try {
        return holder === undefined ? await actOnCard(remote, item, act, extra) : await mail.request(holder.instance, { type: 'card', item, act, extra })
      } finally {
        scheduleSoon()
      }
    },
    audit,
    warn: message => engine.warn(message),
    info: message => engine.info(message),
  })
  const finishApproval = (entry, outcome, { text = '', by } = {}) => {
    if (entry.done) return
    entry.done = true
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    entry.signal?.removeEventListener?.('abort', entry.onAbort)
    entry.taken?.removeEventListener?.('abort', entry.onTaken)
    pendingApprovals.delete(entry.key)
    if (text !== '') entry.settleText = text
    if (entry.kept !== undefined && entry.settleText !== undefined) void feishu.settle(entry.kept, entry.settleText)
    entry.resolve(outcome === undefined ? undefined : { outcome, by })
  }
  const recordApproval = (membership, request, outcome, by) => {
    try {
      engine.record(membership.store, membership.chain.chainId, {
        kind: 'approval.remote',
        actor: 'human',
        detail: {
          sessionId: request.agent?.session?.id ?? null,
          toolName: request.toolName ?? '',
          callId: request.callId ?? null,
          outcome,
          by: `feishu:${by}`,
        },
      })
    } catch (error) {
      engine.warn(`could not record the remote authorization for ${request.toolName ?? 'a tool'}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const pressApproval = (item, act, extra = {}) => {
    const entry = pendingApprovals.get(item.key)
    if (entry === undefined || entry.done) throw new Error('这项授权已经处理过了（在别处处理，或已结束），这次按下没有生效')
    const by = typeof extra.by === 'string' ? extra.by : ''
    const tool = entry.item.action?.toolName || '工具'
    if (act === 'allow') {
      if (entry.item.action.truncated === true) throw new Error('参数被截断的调用不能在飞书允许：去网页看全文后在那里允许')
      finishApproval(entry, 'allowed-once', { by })
      return `已允许本次 ${tool} 调用（${by}）`
    }
    if (act === 'deny') {
      finishApproval(entry, 'rejected', { by })
      return `已拒绝本次 ${tool} 调用（${by}）`
    }
    throw new Error(`未知授权操作 ${act}`)
  }
  /**
   * Send an approval card and wait for its press: { outcome, by? }, or undefined when Feishu cannot answer.
   * H14: `taken` aborts when another answerer of the race (lib/head-approval.js) came first: the card loses its buttons
   * and says who answered.
   */
  const askCard = async (item, signal, asked = () => {}, taken = undefined) => {
    if (taken?.aborted) return undefined
    if (!feishu.ready()) {
      void Promise.resolve(feishu.sync()).catch(error => engine.warn(`feishu sync failed: ${error instanceof Error ? error.message : String(error)}`))
      return undefined
    }
    asked()
    const entry = {
      key: item.key,
      item,
      signal,
      done: false,
      kept: undefined,
      timer: undefined,
      onAbort: undefined,
      resolve: undefined,
      settleText: undefined,
    }
    const decision = new Promise(resolve => { entry.resolve = resolve })
    pendingApprovals.set(entry.key, entry)
    entry.timer = setTimeout(() => finishApproval(entry, 'unavailable', { text: '飞书这边已超时；网页（DSH 会话里的审批卡）还能处理' }), APPROVAL_TIMEOUT_MS)
    entry.timer.unref?.()
    if (signal !== undefined) {
      entry.onAbort = () => finishApproval(entry, 'cancelled', { text: '已取消' })
      signal.addEventListener('abort', entry.onAbort, { once: true })
    }
    if (taken !== undefined) {
      entry.taken = taken
      // H14: answered elsewhere first: the card loses its buttons and says who answered; a press on it is told it is handled.
      entry.onTaken = () => finishApproval(entry, undefined, { text: settledText(taken.reason) })
      taken.addEventListener('abort', entry.onTaken, { once: true })
    }
    const kept = await feishu.send(item, item.title)
    if (kept === null) {
      if (entry.done) return await decision
      finishApproval(entry, undefined)
      return undefined
    }
    entry.kept = kept
    if (entry.done && entry.settleText !== undefined) void feishu.settle(kept, entry.settleText)
    return await decision
  }
  /** H15: the DSH on duty sends the card for a session of this one; cancelled here, the card there says so. */
  const askPeer = async (to, item, signal, taken = undefined) => {
    let onAbort
    let onTaken
    const aborted = new Promise((resolve) => {
      onAbort = () => {
        try { mail.send(to, { type: 'approval-cancel', key: item.key }) } catch { /* the card times out there */ }
        resolve({ outcome: 'cancelled' })
      }
      // H14: answered elsewhere first: the card there says who answered; this answerer has nothing to say.
      onTaken = () => {
        try { mail.send(to, { type: 'approval-cancel', key: item.key, text: settledText(taken.reason) }) } catch { /* the card times out there */ }
        resolve(undefined)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      taken?.addEventListener('abort', onTaken, { once: true })
    })
    try {
      const answer = await Promise.race([mail.request(to, { type: 'approval', item }, { timeoutMs: APPROVAL_TIMEOUT_MS + 60_000 }), aborted])
      return answer ?? undefined
    } catch (error) {
      engine.warn(`feishu authorization through another DSH failed: ${error instanceof Error ? error.message : String(error)}`)
      return { outcome: 'unavailable' }
    } finally {
      signal?.removeEventListener?.('abort', onAbort)
      taken?.removeEventListener?.('abort', onTaken)
    }
  }
  /** H15: what another DSH on this computer asks of this one. */
  const answerPeer = (body) => {
    if (body?.type === 'card') return actOnCard(remote, body.item, body.act, body.extra)
    if (body?.type === 'approval') return askCard(body.item, undefined)
    if (body?.type === 'approval-cancel') {
      const entry = pendingApprovals.get(body.key)
      if (entry !== undefined) finishApproval(entry, typeof body.text === 'string' ? undefined : 'cancelled', { text: typeof body.text === 'string' ? body.text : '已取消' })
      return null
    }
    throw new Error(`unknown request ${body?.type}`)
  }
  /**
   * The Feishu card as one answerer of the race (lib/head-approval.js): undefined when it cannot answer.
   * @param {object} request - DSH ApprovalRequestEvent.
   * @param {AbortSignal} [taken] - aborted when another answerer came first; its reason says who (the card says so).
   */
  const authorize = async (request, taken) => {
    if (disposed || !approvalConfigured(engine.config)) return undefined
    const session = request?.agent?.session
    if (session === undefined) return undefined
    let membership
    try { membership = engine.locate(session) } catch { membership = undefined }
    if (membership === undefined) return undefined
    if (request.signal?.aborted) return 'cancelled'
    if (taken?.aborted) return undefined
    const item = approvalItem(membership, request)
    const asked = () => audit({ kind: 'approval.asked', key: item.key, chainId: membership.chain.chainId, sessionId: session.id, toolName: request.toolName ?? '', reason: request.reason ?? '' })
    let answer
    if (onDuty) {
      answer = await askCard(item, request.signal, asked, taken)
    } else {
      const holder = claims.holderElsewhere(duty)
      if (holder === undefined) return undefined
      asked()
      answer = await askPeer(holder.instance, item, request.signal, taken)
    }
    if (answer === undefined) return undefined
    if (answer.by !== undefined) recordApproval(membership, request, answer.outcome, answer.by)
    return answer.outcome
  }
  const inboxOptions = {
    home: stateDir,
    scan,
    onNew: async item => (await feishu.send(item, item.title)) ?? {},
    onAgain: async (item, kept) => {
      if (kept.messageId !== undefined || !feishu.ready()) return null
      const sent = await feishu.send(item, item.title)
      return sent ?? null
    },
    onGone: (key, kept) => { void feishu.settle(kept, '已处理（不再等待）') },
    onReplace: async (item, kept) => (await feishu.replace(kept, item, `${item.title}（列表已更新）`)) ?? {},
    warn: message => engine.warn(message),
    info: message => engine.info(message),
  }
  takeDuty()
  const tick = () => {
    if (disposed) return
    try {
      takeDuty()
      void Promise.resolve(feishu.sync()).catch(error => engine.warn(`feishu sync failed: ${error instanceof Error ? error.message : String(error)}`))
      if (!onDuty) return
      theInbox().run()
    } catch (error) {
      engine.warn(`feishu tick failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const interval = setInterval(tick, SCAN_MS)
  interval.unref?.()
  const first = setTimeout(tick, 1800)
  first.unref?.()
  engine.onNotice = (...args) => {
    oldNotice?.(...args)
    scheduleSoon()
  }
  return {
    authorize,
    sync: () => feishu.sync(),
    /** L17: the settings page's test card. */
    sendTest: () => feishu.sendTest(),
    ready: () => feishu.ready(),
    dispose: () => {
      if (disposed) return
      disposed = true
      for (const entry of [...pendingApprovals.values()]) finishApproval(entry, 'cancelled', { text: '侧挂已停止，授权已取消' })
      clearInterval(interval)
      clearTimeout(first)
      if (timer !== undefined) clearTimeout(timer)
      if (dutyRetry !== undefined) clearTimeout(dutyRetry)
      engine.onNotice = oldNotice
      feishu.close()
      mail.close()
      try {
        claims.release(duty)
      } catch (error) {
        engine.warn(`feishu: could not release the Feishu duty claim: ${error instanceof Error ? error.message : String(error)}`)
      }
    },
  }
}

/** Exported for tests of the state file location. */
export function feishuStateDir(home) {
  return join(home, 'feishu')
}

/** Whether the optional SDK is installed; only used for diagnostics. */
export function feishuSdkAvailable() {
  try {
    return existsSync(new URL('../node_modules/@larksuiteoapi/node-sdk/package.json', import.meta.url))
  } catch {
    return false
  }
}
